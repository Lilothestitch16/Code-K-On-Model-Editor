// Code K-On! Model Editor - desktop shell. The editor itself is index.html (fully offline).
const { app, BrowserWindow, Menu, shell, dialog } = require('electron');
const path = require('path');

function createWindow() {
  const win = new BrowserWindow({
    width: 1440, height: 900, minWidth: 900, minHeight: 600,
    title: 'Code K-On! Model Editor', backgroundColor: '#ffffff', show: false, icon: path.join(__dirname, 'icon.png'),
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
  });
  win.loadFile(path.join(__dirname, 'index.html'));
  win.once('ready-to-show', () => win.show());
  win.on('page-title-updated', e => e.preventDefault());
  // links open in the normal browser; dropping a file outside the drop zone must not replace the editor
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (url !== win.webContents.getURL()) e.preventDefault(); });
  // exports (GLB, FBX, saved levels...) ask where to save, starting in Documents
  win.webContents.session.on('will-download', (e, item) => {
    item.setSaveDialogOptions({ title: 'Save ' + item.getFilename(), defaultPath: path.join(app.getPath('documents'), item.getFilename()) });
  });
}

const menu = Menu.buildFromTemplate([
  { label: 'File', submenu: [{ role: 'quit', label: 'Exit' }] },
  { label: 'View', submenu: [{ role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' },
    { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }] },
  { label: 'Help', submenu: [{ label: 'About', click: () => dialog.showMessageBox({ type: 'info', title: 'Code K-On! Model Editor',
    message: 'Code K-On! Model Editor', detail: 'Viewer and editor for Code Lyoko levels (.GCN/.PC/.PSP with tin.pc/gfx.pc) and K-On! packs (.bin).\nExports GLTF, GLB, FBX, DAE and SMD.\nVersion ' + app.getVersion() }) }] },
]);

app.whenReady().then(() => { Menu.setApplicationMenu(menu); createWindow(); });
app.on('window-all-closed', () => app.quit());
