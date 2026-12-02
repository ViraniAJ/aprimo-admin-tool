// Desktop build of the extension's lib/browser-files.ts: the same exports, backed by the Electron main process
// (window.exportFiles, see electron/main.js and the type in metadata-export.tsx). Shared tool sources such as
// large-find-cards.tsx import this module in both builds, so they stay identical.
//
// - choose() is a Save dialog for one file; that file's -partN, -warnings and -unread companions are allowed too.
// - Writes go straight to the file on disk, so commit() has nothing to do: a stopped or crashed run resumes by
//   cutting the file back to the size saved with its resume point.
// - The app is its own window, never inside another site's frame, so files can always be picked.


export const browserExportFiles = {
  choose: (suggested: string) => window.exportFiles.choose(suggested),
  open: (path: string, resumeAt?: number) => window.exportFiles.open(path, resumeAt),
  write: (id: number, text: string) => window.exportFiles.write(id, text),
  commit: async (_id: number) => {},
  close: async (id: number) => { await window.exportFiles.close(id) },
  reveal: (path: string) => window.exportFiles.reveal(path),
}

/** Always true in the desktop app. */
export const canPickFiles = () => true

/** The full path chosen in the Save dialog. */
export const displayPath = (path: string) => path

/** The desktop app can't read a saved file back here (the main process only writes): the user chooses it again. */
export const readBack = async (_path: string): Promise<File | null> => null

/** Opens another tool of this page (?tool=…) in this window. */
export function openTool(tool: string) {
  window.location.href = `bulk-versioning.html?tool=${tool}`
}
