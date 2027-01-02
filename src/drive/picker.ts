/**
 * Google Picker: lets the user grant this app access to specific files (drive.file).
 * Picking a folder would grant only the folder itself, not the files in it, so folders can be
 * opened but not picked: the viewer selects the episodes inside (several at once with Ctrl+A).
 */

import { GOOGLE_API_KEY, GOOGLE_APP_ID } from '../config';
import { loadScript } from './auth';

/* eslint-disable @typescript-eslint/no-explicit-any */
declare const gapi: any;
declare const google: any;

let pickerLoaded: Promise<void> | null = null;

function loadPicker(): Promise<void> {
  pickerLoaded ??= loadScript('https://apis.google.com/js/api.js').then(
    () => new Promise<void>((resolve) => gapi.load('picker', () => resolve())),
  );
  return pickerLoaded;
}

export interface PickedItem {
  id: string;
  name: string;
  mimeType: string;
}

/** Opens the Picker; resolves with the chosen items (empty if cancelled). */
export async function pickFiles(token: string): Promise<PickedItem[]> {
  if (!GOOGLE_API_KEY) throw new Error('Brak klucza API Google (VITE_GOOGLE_API_KEY)');
  await loadPicker();
  return new Promise((resolve) => {
    const view = new google.picker.DocsView(google.picker.ViewId.DOCS)
      .setIncludeFolders(true)
      .setSelectFolderEnabled(false)
      .setParent('root')
      .setMode(google.picker.DocsViewMode.LIST);
    const shared = new google.picker.DocsView(google.picker.ViewId.DOCS)
      .setIncludeFolders(true)
      .setSelectFolderEnabled(false)
      .setOwnedByMe(false)
      .setMode(google.picker.DocsViewMode.LIST);
    new google.picker.PickerBuilder()
      .addView(view)
      .addView(shared)
      .enableFeature(google.picker.Feature.MULTISELECT_ENABLED)
      .setOAuthToken(token)
      .setDeveloperKey(GOOGLE_API_KEY)
      .setAppId(GOOGLE_APP_ID)
      .setTitle('Otwórz folder i zaznacz odcinki .m2ts z wersjami (Ctrl+A – wszystkie)')
      .setCallback((d: any) => {
        if (d.action === google.picker.Action.PICKED) {
          resolve(d.docs.map((x: any) => ({ id: x.id, name: x.name, mimeType: x.mimeType })));
        } else if (d.action === google.picker.Action.CANCEL) {
          resolve([]);
        }
      })
      .build()
      .setVisible(true);
  });
}
