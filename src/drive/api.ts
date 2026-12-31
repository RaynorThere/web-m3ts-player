/** Google Drive v3 REST helpers (files are streamed with Range requests). */

import { HttpSource, type ByteSource } from '../io/source';
import { auth } from './auth';

export interface DriveFile {
  id: string;
  name: string;
  size?: number;
  mimeType: string;
  parents?: string[];
  modifiedTime?: string;
}

const API = 'https://www.googleapis.com/drive/v3';
const FIELDS = 'nextPageToken,files(id,name,size,mimeType,parents,modifiedTime)';
export const FOLDER = 'application/vnd.google-apps.folder';

export class AuthRequired extends Error {
  constructor() {
    super('Wymagane zalogowanie');
  }
}

async function get<T>(path: string, params: Record<string, string>): Promise<T> {
  const token = auth.token();
  if (!token) throw new AuthRequired();
  const res = await fetch(`${API}${path}?${new URLSearchParams(params)}`, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 401) throw new AuthRequired();
  if (!res.ok) throw new Error(`Drive API ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json() as Promise<T>;
}

async function list(q: string): Promise<DriveFile[]> {
  const out: DriveFile[] = [];
  let pageToken = '';
  do {
    const r = await get<{ files: (DriveFile & { size?: string })[]; nextPageToken?: string }>('/files', {
      q,
      fields: FIELDS,
      pageSize: '1000',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
      orderBy: 'name_natural',
      ...(pageToken ? { pageToken } : {}),
    });
    out.push(...r.files.map((f) => ({ ...f, size: f.size ? Number(f.size) : undefined })));
    pageToken = r.nextPageToken ?? '';
  } while (pageToken);
  return out;
}

const isVideo = (f: DriveFile) => /\.(m2ts|mts|ts)$/i.test(f.name);

/** All .m2ts files visible to the app (with drive.file: only granted ones). */
export async function listVideos(): Promise<DriveFile[]> {
  const files = await list("trashed = false and mimeType != 'application/vnd.google-apps.folder' and (name contains '.m2ts' or name contains '.mts')");
  return files.filter(isVideo);
}

/** Folders visible to the app (granted folders with drive.file). */
export async function listFolders(parent?: string): Promise<DriveFile[]> {
  const q = parent ? `'${parent}' in parents and trashed = false and mimeType = '${FOLDER}'` : `trashed = false and mimeType = '${FOLDER}'`;
  return list(q);
}

/** Videos and sub-folders inside a folder. */
export async function listFolder(id: string): Promise<{ folders: DriveFile[]; videos: DriveFile[] }> {
  const items = await list(`'${id}' in parents and trashed = false`);
  return { folders: items.filter((f) => f.mimeType === FOLDER), videos: items.filter(isVideo) };
}

export async function getFile(id: string): Promise<DriveFile> {
  const f = await get<DriveFile & { size?: string }>(`/files/${id}`, { fields: 'id,name,size,mimeType,parents', supportsAllDrives: 'true' });
  return { ...f, size: f.size ? Number(f.size) : undefined };
}

/** Byte source streaming a Drive file with the current token (size comes from the metadata). */
export function driveSource(file: DriveFile): ByteSource {
  return new HttpSource(`${API}/files/${file.id}?alt=media&supportsAllDrives=true`, file.name, {
    size: file.size,
    headers: async () => {
      const t = auth.token(0);
      if (!t) throw new AuthRequired();
      return { Authorization: `Bearer ${t}` };
    },
  });
}
