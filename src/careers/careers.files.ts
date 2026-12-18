import { BadRequestException } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { CareerFileKind } from '@prisma/client';

/**
 * Storage and checks for files candidates upload with an application.
 *
 * Files are written to uploads/careers/<applicationId>/ (the same local-disk
 * approach the rest of the backend uses for patient documents) and are only
 * ever served to admins, through CareersController.
 */

export const CAREERS_UPLOAD_DIR = path.join(
  process.cwd(),
  'uploads',
  'careers',
);
export const MAX_FILE_BYTES = 10 * 1024 * 1024; // CV: 10 MB (also the upload hard cap)
export const MAX_WORK_SAMPLE_BYTES = 5 * 1024 * 1024; // each work example: 5 MB
export const MAX_WORK_SAMPLE_FILES = 5;
// Work examples together. With the CV a request can reach ~35 MB, so web.config
// raises IIS's default ~28.6 MB request limit to 40 MB.
export const MAX_TOTAL_BYTES = 25 * 1024 * 1024;

const MIME_BY_EXT: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx':
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx':
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.csv': 'text/csv',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

const ALLOWED_EXTS: Record<CareerFileKind, string[]> = {
  RESUME: ['.pdf', '.doc', '.docx'],
  WORK_SAMPLE: [
    '.pdf',
    '.doc',
    '.docx',
    '.ppt',
    '.pptx',
    '.xls',
    '.xlsx',
    '.csv',
    '.png',
    '.jpg',
    '.jpeg',
    '.webp',
  ],
};

const startsWith = (buf: Buffer, bytes: number[]) =>
  buf.length >= bytes.length && bytes.every((b, i) => buf[i] === b);

const ZIP = [0x50, 0x4b, 0x03, 0x04]; // .docx / .pptx / .xlsx are zip files
const OLE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]; // old .doc / .ppt / .xls

/**
 * Checks the first bytes of the file match its extension, so a renamed program
 * or web page can't be uploaded as "cv.pdf".
 */
function contentMatchesExtension(ext: string, buf: Buffer): boolean {
  switch (ext) {
    case '.pdf':
      return buf.subarray(0, 1024).includes(Buffer.from('%PDF'));
    case '.docx':
    case '.pptx':
    case '.xlsx':
      return startsWith(buf, ZIP);
    case '.doc':
    case '.ppt':
    case '.xls':
      return startsWith(buf, OLE);
    case '.png':
      return startsWith(buf, [0x89, 0x50, 0x4e, 0x47]);
    case '.jpg':
    case '.jpeg':
      return startsWith(buf, [0xff, 0xd8, 0xff]);
    case '.webp':
      return (
        buf.length >= 12 &&
        buf.toString('ascii', 0, 4) === 'RIFF' &&
        buf.toString('ascii', 8, 12) === 'WEBP'
      );
    case '.csv':
      return !buf.subarray(0, 4096).includes(0); // plain text has no NUL bytes
    default:
      return false;
  }
}

export interface ValidatedUpload {
  kind: CareerFileKind;
  originalName: string;
  ext: string;
  mimeType: string;
  buffer: Buffer;
}

/** Cleans the name the candidate's computer gave the file, for display only. */
function cleanOriginalName(name: string): string {
  // Multer decodes multipart file names as latin1; turn them back into UTF-8.
  let decoded = name || 'file';
  try {
    decoded = Buffer.from(decoded, 'latin1').toString('utf8');
  } catch {
    /* keep as is */
  }
  // Drop control characters, quotes and slashes.
  const base = [...path.basename(decoded)]
    .filter(
      (ch) =>
        ch.charCodeAt(0) > 0x1f &&
        ch.charCodeAt(0) !== 0x7f &&
        !'"\\/'.includes(ch),
    )
    .join('')
    .trim();
  return (base || 'file').slice(0, 180);
}

export function validateUpload(
  file: Express.Multer.File,
  kind: CareerFileKind,
): ValidatedUpload {
  const originalName = cleanOriginalName(file.originalname);
  const ext = path.extname(originalName).toLowerCase();
  const label = kind === 'RESUME' ? 'Your CV' : `"${originalName}"`;

  if (!ALLOWED_EXTS[kind].includes(ext)) {
    const allowed = ALLOWED_EXTS[kind]
      .map((e) => e.slice(1).toUpperCase())
      .join(', ');
    throw new BadRequestException(`${label} must be one of: ${allowed}`);
  }
  if (!file.buffer?.length) {
    throw new BadRequestException(`${label} is empty`);
  }
  const maxBytes = kind === 'RESUME' ? MAX_FILE_BYTES : MAX_WORK_SAMPLE_BYTES;
  if (file.size > maxBytes) {
    throw new BadRequestException(
      `${label} is larger than ${maxBytes / (1024 * 1024)} MB`,
    );
  }
  if (!contentMatchesExtension(ext, file.buffer)) {
    throw new BadRequestException(
      `${label} doesn't look like a real ${ext.slice(1).toUpperCase()} file`,
    );
  }
  return {
    kind,
    originalName,
    ext,
    mimeType: MIME_BY_EXT[ext],
    buffer: file.buffer,
  };
}

export function applicationDir(applicationId: string): string {
  return path.join(CAREERS_UPLOAD_DIR, path.basename(applicationId));
}

/** Writes the files to disk and returns the rows to store for them. */
export function writeUploads(
  applicationId: string,
  uploads: ValidatedUpload[],
) {
  const dir = applicationDir(applicationId);
  fs.mkdirSync(dir, { recursive: true });
  return uploads.map((u) => {
    const storedName = `${u.kind === 'RESUME' ? 'cv' : 'sample'}-${randomUUID()}${u.ext}`;
    fs.writeFileSync(path.join(dir, storedName), u.buffer);
    return {
      kind: u.kind,
      originalName: u.originalName,
      storedName,
      mimeType: u.mimeType,
      sizeBytes: u.buffer.length,
    };
  });
}

export function removeApplicationDir(applicationId: string): void {
  try {
    fs.rmSync(applicationDir(applicationId), { recursive: true, force: true });
  } catch (error) {
    console.error(
      `[careers] could not remove files for application ${applicationId}:`,
      error,
    );
  }
}

export function storedFilePath(
  applicationId: string,
  storedName: string,
): string {
  return path.join(applicationDir(applicationId), path.basename(storedName));
}
