/**
 * File validation & URL safety helpers for uploads and remote media fetches.
 */

const ALLOWED_RASTER_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
]);

const ALLOWED_RASTER_EXT_RE = /\.(jpe?g|png|webp|gif)$/i;

const ALLOWED_SUBMISSION_EXT_RE = /\.(pdf|doc|docx|zip)$/i;
const BLOCKED_SUBMISSION_EXT_RE = /\.(html?|svg|js|mjs|cjs|exe|bat|cmd|sh|ps1|php|dll|msi|vbs|jar|scr|com|pif)$/i;
const ALLOWED_SUBMISSION_MIMES = new Set([
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/zip',
  'application/x-zip-compressed',
  'multipart/x-zip',
]);

/**
 * Verifies raster image uploads using MIME, extension, and binary magic bytes
 * so spoofed SVG/HTML files cannot be uploaded as profile pictures.
 */
const isValidRasterImage = (buffer, mimetype, originalname = '') => {
  if (!buffer || !Buffer.isBuffer(buffer) || buffer.length < 12) return false;
  if (!ALLOWED_RASTER_MIMES.has(String(mimetype || '').toLowerCase())) return false;
  if (!ALLOWED_RASTER_EXT_RE.test(String(originalname || ''))) return false;

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return mimetype === 'image/jpeg';
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
    buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
  ) {
    return mimetype === 'image/png';
  }
  // GIF: GIF87a or GIF89a
  const header6 = buffer.toString('ascii', 0, 6);
  if (header6 === 'GIF87a' || header6 === 'GIF89a') {
    return mimetype === 'image/gif';
  }
  // WebP: RIFF....WEBP
  if (
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return mimetype === 'image/webp';
  }

  return false;
};

/**
 * Validates student assignment submission file extensions and MIME types.
 * Blocks double extensions like `.pdf.exe` via full basename segment checks.
 */
const isAllowedSubmissionFile = (originalname = '', mimetype = '') => {
  const cleanName = String(originalname || '').trim();
  if (!cleanName || cleanName.includes('..') || /[\\/]/.test(cleanName)) return false;
  if (BLOCKED_SUBMISSION_EXT_RE.test(cleanName)) return false;
  // Also reject any intermediate dangerous segment (e.g. "report.exe.pdf" or "shell.html.zip")
  const parts = cleanName.toLowerCase().split('.');
  if (parts.length > 2) {
    const midExts = parts.slice(1, -1);
    const dangerousMid = new Set(['html', 'htm', 'svg', 'js', 'mjs', 'cjs', 'exe', 'bat', 'cmd', 'sh', 'ps1', 'php', 'dll', 'vbs']);
    if (midExts.some((ext) => dangerousMid.has(ext))) return false;
  }
  if (!ALLOWED_SUBMISSION_EXT_RE.test(cleanName)) return false;
  return ALLOWED_SUBMISSION_MIMES.has(String(mimetype || '').toLowerCase());
};

/**
 * Prevents SSRF when server-side zipping remote submission URLs.
 */
const isTrustedCloudinaryUrl = (rawUrl) => {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === 'res.cloudinary.com';
  } catch {
    return false;
  }
};

module.exports = {
  isValidRasterImage,
  isAllowedSubmissionFile,
  isTrustedCloudinaryUrl,
  ALLOWED_RASTER_MIMES,
};
