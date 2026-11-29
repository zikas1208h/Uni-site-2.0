'use strict';

const DEFAULT_WORKING_DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Saturday'];
const NUM_GROUPS = 6;
const NUM_SECTIONS = 2;

const DEFAULT_VENUES = [
  { name: 'Amphitheatre 1', type: 'amphitheatre' },
  { name: 'Amphitheatre 2', type: 'amphitheatre' },
  { name: 'Amphitheatre 3', type: 'amphitheatre' },
  { name: 'Amphitheatre 4', type: 'amphitheatre' },
  { name: 'Lab 1', type: 'lab' },
  { name: 'Lab 2', type: 'lab' },
  { name: 'Lab 3', type: 'lab' },
  { name: 'Lab 4', type: 'lab' },
  { name: 'Lab 5', type: 'lab' },
  { name: 'Lab 6', type: 'lab' },
  { name: 'Lab 7', type: 'lab' },
  { name: 'Lab 8', type: 'lab' },
  { name: 'Room A5', type: 'room' },
  { name: 'Room A6', type: 'room' },
];

const toMin = (t) => {
  const [h, m] = String(t || '08:00').split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
};

const toTime = (m) =>
  `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

const buildTimeSlots = (dayStart = '08:00', dayEnd = '18:00', duration = 120, breakMin = 0) => {
  const startM = toMin(dayStart);
  const endM = toMin(dayEnd);
  const dur = Math.max(30, Number(duration) || 120);
  const gap = Math.max(0, Number(breakMin) || 0);
  const slots = [];
  for (let s = startM; s + dur <= endM; s += dur + gap) {
    slots.push({ start: s, end: s + dur });
  }
  return slots;
};

const shuffle = (arr) => {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

const intervalsOverlap = (aStart, aEnd, bStart, bEnd) => aStart < bEnd && bStart < aEnd;

class Registry {
  constructor() {
    this.buckets = new Map();
  }

  _hasConflict(key, start, end) {
    const list = this.buckets.get(key);
    if (!list) return false;
    return list.some(iv => intervalsOverlap(start, end, iv.start, iv.end));
  }

  _add(key, start, end) {
    if (!this.buckets.has(key)) this.buckets.set(key, []);
    this.buckets.get(key).push({ start, end });
  }

  vKey(venue, day) { return `V|${venue}|${day}`; }
  sKey(staffId, day) { return `S|${staffId}|${day}`; }
  gKey(year, group, sec, day) { return `G|${year || 0}|${group}|${sec}|${day}`; }

  isVenueFree(venue, day, start, end) {
    return !this._hasConflict(this.vKey(venue, day), start, end);
  }

  canPlace(venue, staffId, year, group, section, day, start, end, isLecture) {
    if (!this.isVenueFree(venue, day, start, end)) return false;
    if (this._hasConflict(this.sKey(staffId, day), start, end)) return false;

    if (isLecture) {
      if (this._hasConflict(this.gKey(year, group, 0, day), start, end)) return false;
      for (let s = 1; s <= NUM_SECTIONS; s++) {
        if (this._hasConflict(this.gKey(year, group, s, day), start, end)) return false;
      }
    } else {
      if (this._hasConflict(this.gKey(year, group, section, day), start, end)) return false;
      if (this._hasConflict(this.gKey(year, group, 0, day), start, end)) return false;
    }
    return true;
  }

  place(venue, staffId, year, group, section, day, start, end, isLecture) {
    this._add(this.vKey(venue, day), start, end);
    this._add(this.sKey(staffId, day), start, end);
    if (isLecture) {
      this._add(this.gKey(year, group, 0, day), start, end);
      for (let s = 1; s <= NUM_SECTIONS; s++) {
        this._add(this.gKey(year, group, s, day), start, end);
      }
    } else {
      this._add(this.gKey(year, group, section, day), start, end);
    }
  }
}

class StaffTracker {
  constructor() {
    this.days = {};
    this.slots = {};
  }

  init(id) {
    if (!this.days[id]) this.days[id] = [];
  }

  slotsOnDay(id, day) {
    return this.slots[`${id}|${day}`] || 0;
  }

  canUse(id, day, maxDays, maxPerDay) {
    this.init(id);
    const inDay = this.days[id].includes(day);
    if (!inDay && this.days[id].length >= maxDays) return false;
    if (this.slotsOnDay(id, day) >= maxPerDay) return false;
    return true;
  }

  record(id, day) {
    this.init(id);
    if (!this.days[id].includes(day)) this.days[id].push(day);
    const k = `${id}|${day}`;
    this.slots[k] = (this.slots[k] || 0) + 1;
  }
}

const buildPools = (rooms) => {
  const source = Array.isArray(rooms) && rooms.length > 0 ? rooms : DEFAULT_VENUES;
  const pools = { amphitheatre: [], lab: [], room: [] };
  source.forEach(r => {
    const t = r.type || 'room';
    if (!pools[t]) pools[t] = [];
    pools[t].push(r.name);
  });
  return pools;
};

const freePick = (pool, reg, day, start, end) => {
  const sh = shuffle(pool);
  for (let i = 0; i < sh.length; i++) {
    if (reg.isVenueFree(sh[i], day, start, end)) return sh[i];
  }
  return null;
};

const generateMasterSchedule = (courses, config = {}) => {
  const workingDays = (Array.isArray(config.workingDays) && config.workingDays.length > 0)
    ? config.workingDays
    : DEFAULT_WORKING_DAYS;

  const dayStart = config.dayStartTime || '08:00';
  const dayEnd   = config.dayEndTime   || '18:00';
  const breakMin = Number(config.breakBetweenSlots ?? 0);

  const lectureDur = Number(config.lectureDuration || 120);
  const sectionDur = Number(config.sectionDuration || 120);

  const lectureSlots = buildTimeSlots(dayStart, dayEnd, lectureDur, breakMin);
  const sectionSlots = buildTimeSlots(dayStart, dayEnd, sectionDur, breakMin);

  const docMaxDays   = 3;
  const docMaxPerDay = config.maxLecturesPerDay === 0 ? 999 : (Number(config.maxLecturesPerDay) || 4);
  const astMaxDays   = 3;
  const astMaxPerDay = config.maxSectionsPerDay === 0 ? 999 : (Number(config.maxSectionsPerDay) || 5);

  const slots = [];
  const warnings = [];
  const reg = new Registry();
  const tracker = new StaffTracker();
  const venues = buildPools(config.rooms);

  // PASS 1: LECTURES — 1 lecture per group per week, doctor covers 3 groups each
  for (const course of courses) {
    const docs = course.doctors || [];
    if (!docs.length) {
      warnings.push(`${course.courseCode}: no doctor`);
      continue;
    }
    const lecturePool = venues.amphitheatre.length ? venues.amphitheatre : venues.room;

    for (let group = 1; group <= NUM_GROUPS; group++) {
      const doc = docs.length >= 2 ? (group <= 3 ? docs[0] : docs[1]) : docs[0];
      const docId = String(doc._id || doc);
      let placed = false;

      const days = shuffle(workingDays);
      const tss = shuffle(lectureSlots);

      outer1: for (const day of days) {
        if (!tracker.canUse(docId, day, docMaxDays, docMaxPerDay)) continue;
        for (const ts of tss) {
          const venue = freePick(lecturePool, reg, day, ts.start, ts.end);
          if (!venue) continue;
          if (!reg.canPlace(venue, docId, course.year || 0, group, 0, day, ts.start, ts.end, true)) continue;

          reg.place(venue, docId, course.year || 0, group, 0, day, ts.start, ts.end, true);
          tracker.record(docId, day);
          slots.push({
            day,
            startTime: toTime(ts.start),
            endTime: toTime(ts.end),
            type: 'lecture',
            venue,
            venueType: venues.amphitheatre.includes(venue) ? 'amphitheatre' : 'room',
            courseId: course._id,
            courseCode: course.courseCode,
            courseName: course.courseName,
            staffId: docId,
            staffName: doc.firstName ? `Dr. ${doc.firstName} ${doc.lastName}` : docId,
            staffRole: 'doctor',
            group,
            section: null,
          });
          placed = true;
          break outer1;
        }
      }
      if (!placed) warnings.push(`${course.courseCode} Group ${group}: lecture unscheduled`);
    }
  }

  // PASS 2: SECTIONS — 1 section per group × section per week
  for (const course of courses) {
    const asstList = course.assistants || [];
    if (!asstList.length) {
      warnings.push(`${course.courseCode}: no assistant`);
      continue;
    }
    const sectionPool = venues.lab.concat(venues.room);

    const allJobs = [];
    for (let g = 1; g <= NUM_GROUPS; g++) {
      for (let sc = 1; sc <= NUM_SECTIONS; sc++) {
        allJobs.push({ group: g, section: sc });
      }
    }
    const jobs = shuffle(allJobs);
    let aIdx = 0;

    for (const job of jobs) {
      let placed = false;
      for (let att = 0; att < asstList.length; att++) {
        const asst = asstList[(aIdx + att) % asstList.length];
        const aId = String(asst._id || asst);
        const days = shuffle(workingDays);
        const tss = shuffle(sectionSlots);

        outer2: for (const day of days) {
          if (!tracker.canUse(aId, day, astMaxDays, astMaxPerDay)) continue;
          for (const ts of tss) {
            const venue = freePick(sectionPool, reg, day, ts.start, ts.end);
            if (!venue) continue;
            if (!reg.canPlace(venue, aId, course.year || 0, job.group, job.section, day, ts.start, ts.end, false)) continue;

            reg.place(venue, aId, course.year || 0, job.group, job.section, day, ts.start, ts.end, false);
            tracker.record(aId, day);
            slots.push({
              day,
              startTime: toTime(ts.start),
              endTime: toTime(ts.end),
              type: 'section',
              venue,
              venueType: venues.lab.includes(venue) ? 'lab' : 'room',
              courseId: course._id,
              courseCode: course.courseCode,
              courseName: course.courseName,
              staffId: aId,
              staffName: asst.firstName ? `${asst.firstName} ${asst.lastName}` : aId,
              staffRole: 'assistant',
              group: job.group,
              section: job.section,
            });
            placed = true;
            aIdx++;
            break outer2;
          }
        }
        if (placed) break;
      }
      if (!placed) warnings.push(`${course.courseCode} G${job.group}S${job.section}: section unscheduled`);
    }
  }

  const dayIdx = { Sunday: 0, Monday: 1, Tuesday: 2, Wednesday: 3, Thursday: 4, Friday: 5, Saturday: 6 };
  slots.sort((a, b) => {
    const dd = (dayIdx[a.day] ?? 9) - (dayIdx[b.day] ?? 9);
    return dd !== 0 ? dd : toMin(a.startTime) - toMin(b.startTime);
  });

  return { slots, warnings };
};

const generateSchedule = (student, enrolledCourses, config) => {
  const master = config && config._masterSlots ? config._masterSlots : [];
  const g = student.lectureGroup;
  const s = student.section;
  if (!g || !s) return [];
  const enrolled = {};
  (enrolledCourses || []).forEach(c => { enrolled[String(c._id || c)] = true; });
  return master.filter(slot =>
    enrolled[String(slot.courseId)] &&
    ((slot.type === 'lecture' && slot.group === g) ||
      (slot.type === 'section' && slot.group === g && slot.section === s))
  );
};

module.exports = {
  generateMasterSchedule,
  generateSchedule,
  buildTimeSlots,
  DEFAULT_VENUES,
  DEFAULT_WORKING_DAYS,
  toMin,
  toTime,
};
