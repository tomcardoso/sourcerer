import { ipcMain } from 'electron';
import { approveExtensionAccess, denyExtensionAccess } from '../http-server';

export function registerHttpHandlers(): void {
  ipcMain.handle('http:approve-extension', (_event, requestId: string): void => {
    approveExtensionAccess(requestId);
  });
  ipcMain.handle('http:deny-extension', (_event, requestId: string): void => {
    denyExtensionAccess(requestId);
  });
}
