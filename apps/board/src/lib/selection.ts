const storageKey = 'atlas.selection';

/** The project the Board last showed, and the version last shown in each project. */
export interface BoardSelection {
  projectId: string;
  versions: Record<string, string>;
}

function isVersions(value: unknown): value is Record<string, string> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((id) => typeof id === 'string')
  );
}

/** Reads the saved selection. Anything missing, blocked or malformed reads as no selection. */
export function readSelection(): BoardSelection {
  const selection: BoardSelection = { projectId: '', versions: {} };
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(storageKey) ?? 'null');
    if (typeof stored !== 'object' || stored === null) return selection;
    const { projectId, versions } = stored as Record<string, unknown>;
    if (typeof projectId === 'string') selection.projectId = projectId;
    if (isVersions(versions)) selection.versions = { ...versions };
  } catch {
    // Browser storage can be blocked or hold something else; the Board then starts unselected.
  }
  return selection;
}

function save(selection: BoardSelection): void {
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(selection));
  } catch {
    // The selection still holds for this page when saving is unavailable.
  }
}

export function saveProject(projectId: string): void {
  save({ ...readSelection(), projectId });
}

export function saveVersion(projectId: string, versionId: string): void {
  const selection = readSelection();
  save({ ...selection, versions: { ...selection.versions, [projectId]: versionId } });
}
