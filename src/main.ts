/*
 * pixelart — a browser-based pixel art editor
 * Copyright (C) 2026 Benoit Goyette
 *
 * Free software under the GNU General Public License v3 or later, without any
 * warranty. See the LICENSE file at the root of this repository.
 */

import {
  MAX_SHEET_PX,
  MirrorAxis,
  PixelDoc,
  RGBA,
  Rect,
  Region,
  Renderer,
  TRANSPARENT,
  liftRegion,
  linePoints,
  mirrorHalf,
  rotate,
  stampRegion,
  toPngBlob,
  toSpriteSheetBlob,
} from './canvas';
import {
  SavedAnimation,
  decodeFrame,
  deleteAnimation,
  encodeFrame,
  findByName,
  listAnimations,
  newAnimationId,
  saveAnimation,
  uniqueName,
} from './library';
import { encodeGif } from './gif';
import {
  FitMode,
  countColors,
  fileToBitmap,
  isImageFile,
  resampleToGrid,
} from './import';
import {
  DEFAULT_PALETTE,
  MAX_CUSTOM_SWATCHES,
  hexToRgba,
  parseSwatches,
  rgbaToCss,
  rgbaToHex,
  withSwatch,
  withoutSwatch,
} from './palette';
import {
  BRUSH_SIZES,
  BrushSize,
  TOOLS,
  ToolId,
  applyTool,
  fillShape,
  hasBrushSize,
  hasShapeFill,
  isBrushSize,
  isDestructive,
  isMarquee,
  isShapeTool,
  strokePolygon,
  strokeShape,
} from './tools';

const STORAGE_KEY = 'pixelart:doc';
const SETTINGS_KEY = 'pixelart:settings';
const SWATCHES_KEY = 'pixelart:swatches';
const MAX_HISTORY = 100;

const el = <T extends HTMLElement>(id: string): T => {
  const node = document.getElementById(id);
  if (!node) throw new Error(`missing element #${id}`);
  return node as T;
};

const canvas = el<HTMLCanvasElement>('canvas');
const stage = el<HTMLElement>('stage');
const toolsEl = el<HTMLDivElement>('tools');
const paletteEl = el<HTMLDivElement>('palette');
const currentSwatch = el<HTMLDivElement>('current-swatch');
const colorInput = el<HTMLInputElement>('color-input');
const sizeSelect = el<HTMLSelectElement>('doc-size');
const gridToggle = el<HTMLInputElement>('show-grid');
const zoomInput = el<HTMLInputElement>('zoom');
const zoomValue = el<HTMLSpanElement>('zoom-value');
const rotateInput = el<HTMLInputElement>('rotate');
const rotateValue = el<HTMLSpanElement>('rotate-value');
const statusEl = el<HTMLSpanElement>('status');
const exportScale = el<HTMLSelectElement>('export-scale');
const backgroundSelect = el<HTMLSelectElement>('background');
const backgroundColor = el<HTMLInputElement>('background-color');
const pencilSizeSelect = el<HTMLSelectElement>('pencil-size');
const eraserSizeSelect = el<HTMLSelectElement>('eraser-size');
const pencilSizeField = el<HTMLLabelElement>('pencil-size-field');
const eraserSizeField = el<HTMLLabelElement>('eraser-size-field');
const shapeFillSelect = el<HTMLSelectElement>('shape-fill');
const shapeFillColor = el<HTMLInputElement>('shape-fill-color');
const shapeSection = el<HTMLElement>('shape-section');
const importButton = el<HTMLButtonElement>('import-image');
const importFile = el<HTMLInputElement>('import-file');
const importFit = el<HTMLSelectElement>('import-fit');
const importSnap = el<HTMLInputElement>('import-snap');
const mirrorTool = el<HTMLButtonElement>('mirror-tool');
const mirrorAxisSelect = el<HTMLSelectElement>('mirror-axis');
const mirrorAxisField = el<HTMLLabelElement>('mirror-axis-field');
const mirrorHint = el<HTMLParagraphElement>('mirror-hint');
const shapeFillPalette = el<HTMLDivElement>('shape-fill-palette');
const shapeFillCustomPalette = el<HTMLDivElement>('shape-fill-custom-palette');
const customPalette = el<HTMLDivElement>('custom-palette');
const saveSwatchButton = el<HTMLButtonElement>('save-swatch');
const saveDialog = el<HTMLDialogElement>('save-dialog');
const saveName = el<HTMLInputElement>('save-name');
const saveHint = el<HTMLParagraphElement>('save-hint');
const saveTitle = el<HTMLHeadingElement>('save-title');
const saveLabel = el<HTMLLabelElement>('save-label');
const saveSuffix = el<HTMLSpanElement>('save-suffix');
const copyDialog = el<HTMLDialogElement>('copy-dialog');
const copySummary = el<HTMLParagraphElement>('copy-summary');
const copyMode = el<HTMLSelectElement>('copy-mode');
const copyFrame = el<HTMLSelectElement>('copy-frame');
const copyFrom = el<HTMLSelectElement>('copy-from');
const copyTo = el<HTMLSelectElement>('copy-to');
const copySingleRow = el<HTMLDivElement>('copy-single-row');
const copyRangeRow = el<HTMLDivElement>('copy-range-row');
const exportDialog = el<HTMLDialogElement>('export-dialog');
const unsavedDialog = el<HTMLDialogElement>('unsaved-dialog');
const unsavedMessage = el<HTMLParagraphElement>('unsaved-message');
const libraryDialog = el<HTMLDialogElement>('library-dialog');
const libraryList = el<HTMLDivElement>('library-list');
const libraryEmpty = el<HTMLParagraphElement>('library-empty');
const projectNameEl = el<HTMLSpanElement>('project-name');
const filmstripEl = el<HTMLDivElement>('filmstrip');
const frameCounter = el<HTMLSpanElement>('frame-counter');
const playButton = el<HTMLButtonElement>('play');
const fpsSelect = el<HTMLSelectElement>('fps');

const renderer = new Renderer(canvas);

/** Set by loadFrames() and consumed at boot; declared first to dodge the TDZ. */
let pendingFrameIndex = 0;

/**
 * Every frame of the animation, all the same size. `doc` always aliases the one
 * being edited, so the drawing code stays frame-agnostic.
 */
let frames: PixelDoc[] = loadFrames();
let frameIndex = 0;
let doc = frames[0];
let tool: ToolId = 'pencil';
let color: RGBA = hexToRgba(colorInput.value);
let zoom = Number(zoomInput.value);
let showGrid = gridToggle.checked;
/** null means the art keeps its own transparency, on screen and on export. */
let background: string | null = null;
/** Remembered between saves so re-exporting doesn't mean retyping the name. */
let lastFilename = '';
/** Pencil and eraser carry independent widths, the way desktop editors do. */
let pencilSize: BrushSize = 1;
let eraserSize: BrushSize = 1;
/**
 * Mirror editing is a modifier on whatever tool is in hand rather than a tool of
 * its own, so it stays on across tool changes until it's switched off.
 */
let mirrorOn = false;
let mirrorAxis: MirrorAxis = 'vertical';

/**
 * History spans frames, so each entry records which ones it covers. A stroke
 * touches one; a copy into a range touches several and still undoes as a unit.
 */
interface FrameSnapshot {
  frame: number;
  data: Uint8ClampedArray;
}
type Snapshot = FrameSnapshot[];

const undoStack: Snapshot[] = [];
const redoStack: Snapshot[] = [];
let strokeOpen = false;
let lastCell: [number, number] | null = null;
/** Vertices placed so far, and the pixels underneath them. Empty when idle. */
let polygonPoints: Array<[number, number]> = [];
let polygonBase: Uint8ClampedArray | null = null;
/** Pixels as they stood before the pending rotation; null when none is pending. */
let rotateBase: Uint8ClampedArray | null = null;
/** Marquee from the select tool, in art pixels, and the corner it started at. */
let selection: Rect | null = null;
let selectOrigin: [number, number] | null = null;
/**
 * A selection being dragged: the pixels lifted off the canvas, the frame as it
 * stood before the drag, the rectangle they came from, and where inside it the
 * cursor took hold. All null when no move is in flight.
 */
let moveRegion: Region | null = null;
let moveBase: Uint8ClampedArray | null = null;
let moveFrom: Rect | null = null;
let moveGrab: [number, number] | null = null;
/** Where a shape drag started, and the canvas to redraw it against each move. */
let shapeOrigin: [number, number] | null = null;
let shapeBase: Uint8ClampedArray | null = null;

sizeSelect.value = String(doc.width);

// --- history -----------------------------------------------------------------

function captureFrames(indices: number[]): Snapshot {
  return indices.map((frame) => ({ frame, data: frames[frame].snapshot() }));
}

function restoreSnapshot(entry: Snapshot): void {
  for (const item of entry) frames[item.frame].restore(item.data);
}

function pushHistory(entry: Snapshot): void {
  undoStack.push(entry);
  if (undoStack.length > MAX_HISTORY) undoStack.shift();
  redoStack.length = 0;
}

function beginStroke(): void {
  if (strokeOpen) return;
  pushHistory(captureFrames([frameIndex]));
  strokeOpen = true;
}

function endStroke(): void {
  if (!strokeOpen) return;
  strokeOpen = false;
  persist();
}

/** Throws away the open stroke's undo entry — for edits abandoned, not applied. */
function discardStroke(): void {
  if (!strokeOpen) return;
  undoStack.pop();
  strokeOpen = false;
}

function undo(): void {
  stopPlayback();
  // Mid-polygon, undo means "drop the polygon" rather than reaching past it.
  if (polygonBase !== null) return cancelPolygon();
  finishRotation();
  const previous = undoStack.pop();
  if (!previous) return status('nothing to undo');

  redoStack.push(captureFrames(previous.map((item) => item.frame)));
  restoreSnapshot(previous);
  // Follow the edit back to the frame it happened on.
  showFrame(previous[0].frame);
  persist();
  if (previous.length > 1) status(`undid a change across ${previous.length} frames`);
}

function redo(): void {
  stopPlayback();
  cancelPolygon();
  finishRotation();
  const next = redoStack.pop();
  if (!next) return status('nothing to redo');

  undoStack.push(captureFrames(next.map((item) => item.frame)));
  restoreSnapshot(next);
  showFrame(next[0].frame);
  persist();
}

/**
 * Keeps history pointing at the right frames after one is inserted or removed.
 * `remap` returns the entry's new index, or null to drop it entirely.
 */
function remapHistory(remap: (frame: number) => number | null): void {
  for (const stack of [undoStack, redoStack]) {
    for (let i = stack.length - 1; i >= 0; i--) {
      const mapped: Snapshot = [];
      for (const item of stack[i]) {
        const next = remap(item.frame);
        if (next !== null) mapped.push({ frame: next, data: item.data });
      }
      // An entry covering only deleted frames has nothing left to restore.
      if (mapped.length === 0) stack.splice(i, 1);
      else stack[i] = mapped;
    }
  }
}

// --- frames ------------------------------------------------------------------

/** Thumbnails, parallel to `frames`, so a repaint doesn't rebuild the DOM. */
let frameViews: Array<{ root: HTMLElement; thumb: HTMLCanvasElement }> = [];

/** Switches the edited frame without disturbing pending tool state. */
function showFrame(index: number): void {
  frameIndex = Math.min(Math.max(index, 0), frames.length - 1);
  doc = frames[frameIndex];
  syncFilmstrip();
  render();
}

function selectFrame(index: number): void {
  // Picking a frame by hand means "stop here", not "stop and jump back".
  stopPlayback(false);
  if (index === frameIndex || index < 0 || index >= frames.length) return;
  // Pending edits belong to the frame that started them.
  cancelPolygon();
  finishRotation();
  clearSelection();
  showFrame(index);
  // Remember where you were, without claiming the animation changed.
  writeWork();
  status(`frame ${frameIndex + 1} of ${frames.length}`);
}

function buildFilmstrip(): void {
  filmstripEl.textContent = '';
  frameViews = frames.map((frame, index) => {
    const root = document.createElement('button');
    root.type = 'button';
    root.className = 'frame-item';
    root.title = `Edit frame ${index + 1}`;

    const label = document.createElement('span');
    label.className = 'frame-label';
    label.textContent = String(index + 1);

    const thumb = document.createElement('canvas');
    thumb.className = 'frame-thumb';
    thumb.width = frame.width;
    thumb.height = frame.height;

    root.append(label, thumb);
    root.addEventListener('pointerdown', (event) => beginFrameDrag(index, event));
    root.addEventListener('click', () => {
      // A drag ends with a click event too; that one isn't a selection.
      if (justDragged) return;
      selectFrame(index);
    });
    filmstripEl.appendChild(root);
    return { root, thumb };
  });
  syncFilmstrip();
}

// --- reordering --------------------------------------------------------------

const DRAG_THRESHOLD = 4; // px of travel before a click becomes a drag

let dragFrom: number | null = null;
let dragOrigin: { x: number; y: number } | null = null;
/** Insertion slot in 0..frames.length, i.e. the gap the frame would land in. */
let dragSlot: number | null = null;
let dragging = false;
let justDragged = false;

function beginFrameDrag(index: number, event: PointerEvent): void {
  if (event.button !== 0) return;
  dragFrom = index;
  dragOrigin = { x: event.clientX, y: event.clientY };
  dragging = false;
}

/** Which gap the cursor sits in, by comparing against each thumbnail's midpoint. */
function slotAt(clientX: number): number {
  for (let i = 0; i < frameViews.length; i++) {
    const rect = frameViews[i].root.getBoundingClientRect();
    if (clientX < rect.left + rect.width / 2) return i;
  }
  return frameViews.length;
}

function paintDropHint(): void {
  frameViews.forEach((view, index) => {
    view.root.classList.toggle('dragging', dragging && index === dragFrom);
    view.root.classList.toggle('drop-before', dragging && index === dragSlot);
    view.root.classList.toggle(
      'drop-after',
      dragging && dragSlot === frameViews.length && index === frameViews.length - 1,
    );
  });
}

window.addEventListener('pointermove', (event) => {
  if (dragFrom === null || dragOrigin === null) return;

  if (!dragging) {
    const travel = Math.hypot(event.clientX - dragOrigin.x, event.clientY - dragOrigin.y);
    if (travel < DRAG_THRESHOLD) return;
    dragging = true;
    stopPlayback(false);
    status('drop to reorder');
  }

  dragSlot = slotAt(event.clientX);
  paintDropHint();
});

window.addEventListener('pointerup', () => {
  if (dragFrom !== null && dragging && dragSlot !== null) {
    moveFrame(dragFrom, dragSlot);
    // Swallow the click this pointerup is about to produce.
    justDragged = true;
    setTimeout(() => (justDragged = false), 0);
  }
  endFrameDrag();
});

window.addEventListener('pointercancel', endFrameDrag);

function endFrameDrag(): void {
  dragFrom = null;
  dragOrigin = null;
  dragSlot = null;
  dragging = false;
  paintDropHint();
}

/** Moves a frame into an insertion slot, keeping history pointing at the art. */
function moveFrame(from: number, slot: number): void {
  // Removing the frame first shifts every later slot down by one.
  const to = slot > from ? slot - 1 : slot;
  if (to === from) return;

  cancelPolygon();
  finishRotation();

  const [moved] = frames.splice(from, 1);
  frames.splice(to, 0, moved);

  remapHistory((frame) => {
    if (frame === from) return to;
    if (from < frame && frame <= to) return frame - 1;
    if (to <= frame && frame < from) return frame + 1;
    return frame;
  });

  buildFilmstrip();
  showFrame(to);
  persist();
  status(`moved frame ${from + 1} to position ${to + 1}`);
}

function paintThumb(index: number): void {
  const view = frameViews[index];
  if (!view) return;
  const ctx = view.thumb.getContext('2d');
  if (!ctx) return;
  const frame = frames[index];
  ctx.clearRect(0, 0, view.thumb.width, view.thumb.height);
  ctx.putImageData(new ImageData(frame.data.slice(), frame.width, frame.height), 0, 0);
}

function syncFilmstrip(): void {
  frameViews.forEach((view, index) => {
    view.root.classList.toggle('current', index === frameIndex);
    paintThumb(index);
  });
  frameCounter.textContent = `${frameIndex + 1} / ${frames.length}`;
  frameViews[frameIndex]?.root.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

// --- library -----------------------------------------------------------------

/** Identity in the library, when this work came from or was saved to it. */
let projectId: string | null = null;
let projectName = '';
/** Edited since the last library save. The autosave is separate and constant. */
let dirty = false;

function syncProjectName(): void {
  projectNameEl.textContent = `${projectName || 'untitled'}${dirty ? ' •' : ''}`;
  projectNameEl.title = dirty ? 'Unsaved changes' : 'Saved';
}

function frameWord(count: number): string {
  return `${count} frame${count === 1 ? '' : 's'}`;
}

/**
 * Three-way prompt for work that would be lost. Esc and Cancel both mean
 * "stay put", so the destructive path always needs a deliberate answer.
 */
function askUnsaved(message: string): Promise<'save' | 'discard' | 'cancel'> {
  unsavedMessage.textContent = message;
  unsavedDialog.returnValue = '';
  unsavedDialog.showModal();

  return new Promise((resolve) => {
    unsavedDialog.addEventListener(
      'close',
      () => {
        const answer = unsavedDialog.returnValue;
        resolve(answer === 'save' || answer === 'discard' ? answer : 'cancel');
      },
      { once: true },
    );
  });
}

el<HTMLButtonElement>('unsaved-save').addEventListener('click', () => unsavedDialog.close('save'));
el<HTMLButtonElement>('unsaved-discard').addEventListener('click', () =>
  unsavedDialog.close('discard'),
);
el<HTMLButtonElement>('unsaved-cancel').addEventListener('click', () => unsavedDialog.close());

/**
 * Runs the save-first flow for an action that would discard the current work.
 * Returns false when the user backed out, or when the save they asked for
 * didn't happen — either way the caller must not proceed.
 */
async function clearedToDiscard(action: string): Promise<boolean> {
  if (!dirty) return true;
  const subject = projectName ? `"${projectName}"` : 'This drawing';
  const answer = await askUnsaved(`${subject} has unsaved changes. Save before ${action}?`);
  if (answer === 'cancel') return false;
  if (answer === 'discard') return true;
  return saveToLibrary();
}

/** Resolves true only when the animation actually reached the library. */
async function saveToLibrary(): Promise<boolean> {
  stopPlayback();
  cancelPolygon();
  finishRotation();

  const suggested = projectName || uniqueName('animation');
  const entered = await promptForName({
    title: 'Save animation',
    label: 'Animation name',
    value: suggested,
    hint: `${frameWord(frames.length)} · ${doc.width} × ${doc.height}`,
  });
  if (entered === null) {
    status('save cancelled');
    return false;
  }

  const name = entered.trim().slice(0, 60) || suggested;
  const existing = findByName(name);
  if (existing && existing.id !== projectId) {
    if (!confirm(`Replace the saved animation "${existing.name}"?`)) return false;
  }

  const entry: SavedAnimation = {
    // Same name overwrites; a new name saves a copy, leaving the original.
    id: existing?.id ?? (name === projectName && projectId ? projectId : newAnimationId()),
    name,
    width: doc.width,
    height: doc.height,
    index: frameIndex,
    frames: frames.map((frame) => encodeFrame(frame.data)),
    savedAt: Date.now(),
  };

  try {
    saveAnimation(entry);
  } catch {
    status('could not save — storage is full; delete an animation first');
    return false;
  }

  projectId = entry.id;
  projectName = entry.name;
  dirty = false;
  syncProjectName();
  persistSettings();
  status(`saved "${entry.name}" (${frameWord(frames.length)})`);
  return true;
}

/** Starts over: one empty frame at the current canvas size, no library identity. */
async function newDrawing(): Promise<void> {
  stopPlayback();
  cancelPolygon();
  finishRotation();

  if (!(await clearedToDiscard('starting a new drawing'))) {
    return status('new drawing cancelled');
  }

  clearSelection();
  frames = [new PixelDoc(doc.width, doc.height)];
  undoStack.length = 0;
  redoStack.length = 0;
  projectId = null;
  projectName = '';

  buildFilmstrip();
  showFrame(0);
  persist();
  dirty = false; // persist() marks dirty; an empty drawing has nothing to lose
  syncProjectName();
  persistSettings();
  status(`new drawing — ${doc.width} × ${doc.height}`);
}

async function loadFromLibrary(entry: SavedAnimation): Promise<boolean> {
  if (!(await clearedToDiscard(`loading "${entry.name}"`))) return false;

  // Decode everything before touching the editor, so a corrupt entry can't
  // leave a half-loaded animation behind.
  const expected = entry.width * entry.height * 4;
  const loaded: PixelDoc[] = [];
  for (const encoded of entry.frames) {
    const bytes = decodeFrame(encoded, expected);
    if (bytes === null) {
      status(`"${entry.name}" could not be read`);
      return false;
    }
    loaded.push(new PixelDoc(entry.width, entry.height, bytes));
  }

  stopPlayback(false);
  cancelPolygon();
  finishRotation();

  clearSelection();
  frames = loaded;
  undoStack.length = 0;
  redoStack.length = 0;
  sizeSelect.value = String(entry.width);
  buildFilmstrip();
  showFrame(Math.min(entry.index, frames.length - 1));

  projectId = entry.id;
  projectName = entry.name;
  persist();
  dirty = false; // persist() marks dirty; a freshly loaded animation isn't
  syncProjectName();
  persistSettings();
  status(`loaded "${entry.name}" — ${frameWord(frames.length)}`);
  return true;
}

function formatWhen(ms: number): string {
  return new Date(ms).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function buildLibraryList(): void {
  const entries = listAnimations();
  libraryList.textContent = '';
  libraryEmpty.hidden = entries.length > 0;

  for (const entry of entries) {
    const row = document.createElement('div');
    row.className = 'library-row';
    row.classList.toggle('current', entry.id === projectId);

    const thumb = document.createElement('canvas');
    thumb.className = 'library-thumb';
    thumb.width = entry.width;
    thumb.height = entry.height;
    const first = decodeFrame(entry.frames[0], entry.width * entry.height * 4);
    if (first) {
      thumb
        .getContext('2d')
        ?.putImageData(new ImageData(first.slice(), entry.width, entry.height), 0, 0);
    }

    const name = document.createElement('span');
    name.className = 'library-name';
    name.textContent = entry.name;

    const detail = document.createElement('span');
    detail.className = 'library-detail';
    detail.textContent = `${frameWord(entry.frames.length)} · ${entry.width} × ${entry.height} · ${formatWhen(entry.savedAt)}`;

    const meta = document.createElement('div');
    meta.className = 'library-meta';
    meta.append(name, detail);

    const load = document.createElement('button');
    load.type = 'button';
    load.className = 'primary';
    load.textContent = 'Load';
    load.addEventListener('click', async () => {
      // The library dialog closes first: the unsaved prompt is itself modal,
      // and two stacked modals leave the buttons unreachable.
      libraryDialog.close();
      if (!(await loadFromLibrary(entry))) openLibrary();
    });

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = 'Delete';
    remove.addEventListener('click', () => {
      if (!confirm(`Delete "${entry.name}" permanently?`)) return;
      deleteAnimation(entry.id);
      if (entry.id === projectId) {
        // The work stays open, it just no longer corresponds to a saved entry.
        projectId = null;
        dirty = true;
        syncProjectName();
        persistSettings();
      }
      buildLibraryList();
      status(`deleted "${entry.name}"`);
    });

    row.append(thumb, meta, load, remove);
    libraryList.appendChild(row);
  }
}

function openLibrary(): void {
  stopPlayback();
  cancelPolygon();
  finishRotation();
  buildLibraryList();
  libraryDialog.showModal();
}

el<HTMLButtonElement>('new-drawing').addEventListener('click', newDrawing);
el<HTMLButtonElement>('save-animation').addEventListener('click', saveToLibrary);
el<HTMLButtonElement>('open-library').addEventListener('click', openLibrary);
el<HTMLButtonElement>('library-close').addEventListener('click', () => libraryDialog.close());

// --- playback ----------------------------------------------------------------

let playTimer: number | null = null;
/** The frame being edited when playback started, returned to when it stops. */
let playReturnIndex = 0;

function isPlaying(): boolean {
  return playTimer !== null;
}

function startPlayback(): void {
  if (frames.length < 2) return status('add a second frame to preview the animation');
  cancelPolygon();
  finishRotation();

  playReturnIndex = frameIndex;
  playButton.textContent = '■ Stop';
  playButton.classList.add('playing');

  // Chained timeouts rather than an interval: the delay is re-read each tick,
  // so changing the frame rate mid-playback takes effect immediately.
  const step = () => {
    showFrame((frameIndex + 1) % frames.length);
    playTimer = window.setTimeout(step, 1000 / Number(fpsSelect.value));
  };
  playTimer = window.setTimeout(step, 1000 / Number(fpsSelect.value));
  status(`playing ${frames.length} frames at ${fpsSelect.value} fps`);
}

/**
 * Stops the preview. `returnToStart` puts you back on the frame you were
 * editing; passing false keeps whichever frame is on screen.
 */
function stopPlayback(returnToStart = true): void {
  if (playTimer === null) return;
  window.clearTimeout(playTimer);
  playTimer = null;
  playButton.textContent = '▶ Play';
  playButton.classList.remove('playing');

  if (returnToStart && playReturnIndex < frames.length) showFrame(playReturnIndex);
  status(`stopped on frame ${frameIndex + 1}`);
}

function togglePlayback(): void {
  isPlaying() ? stopPlayback() : startPlayback();
}

playButton.addEventListener('click', togglePlayback);
fpsSelect.addEventListener('change', () => {
  persistSettings();
  status(`${fpsSelect.value} fps`);
});

/** Copies the current drawing into a new frame placed right after it. */
function newFrame(): void {
  stopPlayback();
  cancelPolygon();
  finishRotation();

  frames.splice(frameIndex + 1, 0, new PixelDoc(doc.width, doc.height, doc.snapshot()));
  // Everything after the insertion point shifts up by one.
  const inserted = frameIndex + 1;
  remapHistory((frame) => (frame >= inserted ? frame + 1 : frame));

  buildFilmstrip();
  showFrame(inserted);
  persist();
  status(`frame ${frameIndex + 1} of ${frames.length} — copied from the previous one`);
}

function deleteFrame(): void {
  stopPlayback();
  if (frames.length === 1) return status('an animation needs at least one frame');
  if (!confirm(`Delete frame ${frameIndex + 1} of ${frames.length}?`)) return;

  cancelPolygon();
  finishRotation();

  const removed = frameIndex;
  frames.splice(removed, 1);
  // Edits to the deleted frame can no longer be undone onto anything.
  remapHistory((frame) => (frame === removed ? null : frame > removed ? frame - 1 : frame));

  buildFilmstrip();
  showFrame(Math.min(removed, frames.length - 1));
  persist();
  status(`deleted frame ${removed + 1} — ${frames.length} left`);
}

el<HTMLButtonElement>('new-frame').addEventListener('click', newFrame);
el<HTMLButtonElement>('delete-frame').addEventListener('click', deleteFrame);

// Scrolling the strip steps between frames. Accumulated so one flick of a
// trackpad advances a frame or two rather than racing through the whole set.
let wheelTravel = 0;
filmstripEl.addEventListener(
  'wheel',
  (event) => {
    if (frames.length < 2) return;
    event.preventDefault();
    // The strip runs horizontally, but a plain wheel only reports deltaY —
    // take whichever axis the gesture actually moved along.
    wheelTravel += Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
    if (Math.abs(wheelTravel) < 40) return;
    selectFrame(frameIndex + Math.sign(wheelTravel));
    wheelTravel = 0;
  },
  { passive: false },
);

// --- drawing -----------------------------------------------------------------

function cellFromEvent(event: PointerEvent): [number, number] {
  const rect = canvas.getBoundingClientRect();
  const x = Math.floor(((event.clientX - rect.left) / rect.width) * doc.width);
  const y = Math.floor(((event.clientY - rect.top) / rect.height) * doc.height);
  return [x, y];
}

const toolContext = {
  get doc() {
    return doc;
  },
  get color() {
    return color;
  },
  get size() {
    return tool === 'eraser' ? eraserSize : pencilSize;
  },
  setColor: (picked: RGBA) => {
    // Sampling an empty pixel would give an unusable transparent brush.
    if (picked[3] === 0) return status('picked an empty pixel');
    setColor(picked);
    status(`picked ${rgbaToHex(picked)}`);
  },
};

/**
 * Runs a paint operation with the frame echoing every write across the mirror
 * line, then puts the frame back the way it was. Everything that touches pixels
 * goes through PixelDoc.set, so this covers brushes, shapes and fills alike —
 * and leaving it off by default keeps selection moves and frame copies literal.
 */
function withMirror<T>(paint: () => T): T {
  doc.mirror = mirrorOn ? mirrorAxis : null;
  try {
    return paint();
  } finally {
    doc.mirror = null;
  }
}

function paintAt(x: number, y: number): void {
  withMirror(() => applyTool(tool, toolContext, x, y));
  render();
}

/** Shapes are defined by their corners, so the drag is clamped onto the canvas. */
function clampToDoc(x: number, y: number): [number, number] {
  return [
    Math.min(Math.max(x, 0), doc.width - 1),
    Math.min(Math.max(y, 0), doc.height - 1),
  ];
}

/**
 * Confines a shape to the half of the canvas its first point landed in. Without
 * this, an outline crossing the mirror line would be echoed back over the side
 * it came from, and what you drew would be buried under its own reflection.
 * Off-mirror, this is just clampToDoc.
 */
function clampToHalf(x: number, y: number, anchor: [number, number]): [number, number] {
  const [cx, cy] = clampToDoc(x, y);
  if (!mirrorOn) return [cx, cy];

  if (mirrorAxis === 'vertical') {
    const [first, last] = mirrorHalf(doc.width, anchor[0]);
    return [Math.min(Math.max(cx, first), last), cy];
  }
  const [first, last] = mirrorHalf(doc.height, anchor[1]);
  return [cx, Math.min(Math.max(cy, first), last)];
}

/**
 * Redraws the in-progress shape: restore the pre-drag pixels, then stamp the
 * outline for the current corner. Cheap enough to run on every pointermove.
 */
function previewShape(x: number, y: number): void {
  if (shapeOrigin === null || shapeBase === null || !isShapeTool(tool)) return;
  // Captured while the guard above still has `tool` narrowed to a shape.
  const shape = tool;
  const [ox, oy] = shapeOrigin;
  // The far corner can't cross the mirror line; the outline would fold onto itself.
  const [cx, cy] = clampToHalf(x, y, shapeOrigin);

  doc.restore(shapeBase);
  withMirror(() => strokeShape(shape, toolContext, ox, oy, cx, cy, shapeFill()));
  render();
  status(
    `${tool} ${Math.abs(cx - ox) + 1} × ${Math.abs(cy - oy) + 1}${mirrorOn ? ' (mirrored)' : ''}`,
  );
}

// --- selection ---------------------------------------------------------------

function clearSelection(): void {
  cancelMove();
  if (selection === null && selectOrigin === null) return;
  selection = null;
  selectOrigin = null;
  syncCanvasCursor(null);
  render();
}

function insideSelection(x: number, y: number): boolean {
  if (selection === null) return false;
  return (
    x >= selection.x &&
    y >= selection.y &&
    x < selection.x + selection.w &&
    y < selection.y + selection.h
  );
}

/**
 * A live selection is a handle, so the cursor says so: an open hand over it and
 * a closed one while it's being dragged. Pass null when the cursor has left the
 * canvas, which drops back to the drawing crosshair.
 */
function syncCanvasCursor(cell: [number, number] | null): void {
  const overSelection =
    cell !== null &&
    tool === 'select' &&
    selectOrigin === null &&
    moveRegion === null &&
    insideSelection(cell[0], cell[1]);

  canvas.classList.toggle('over-selection', overSelection);
  canvas.classList.toggle('moving-selection', moveRegion !== null);
}

/**
 * Takes hold of the marked rectangle: lifts its pixels out and opens one undo
 * entry for the whole drag. Nothing is drawn yet — the first pointermove paints
 * the preview, so a click that never moves leaves the art untouched.
 */
function beginMove(x: number, y: number): void {
  if (selection === null) return;

  moveRegion = liftRegion(doc, selection);
  moveBase = doc.snapshot();
  moveFrom = { ...selection };
  moveGrab = [x - selection.x, y - selection.y];
  beginStroke();
  syncCanvasCursor([x, y]);
  status(`moving ${selection.w} × ${selection.h} selection`);
}

/**
 * Redraws the drag: the frame as it was, the vacated rectangle wiped to
 * transparent, then the lifted pixels at the cursor. The rectangle stays whole
 * on the canvas rather than letting its edge slide off and lose pixels.
 */
function previewMove(x: number, y: number): void {
  if (moveRegion === null || moveBase === null || moveFrom === null || moveGrab === null) return;

  const nx = Math.min(Math.max(x - moveGrab[0], 0), doc.width - moveRegion.w);
  const ny = Math.min(Math.max(y - moveGrab[1], 0), doc.height - moveRegion.h);

  doc.restore(moveBase);
  fillShape(
    'rect',
    doc,
    moveFrom.x,
    moveFrom.y,
    moveFrom.x + moveFrom.w - 1,
    moveFrom.y + moveFrom.h - 1,
    TRANSPARENT,
  );
  // Stamped last, so where the destination overlaps the source the moved pixels
  // win instead of being wiped by the clear above.
  stampRegion(doc, moveRegion, nx, ny);

  selection = { x: nx, y: ny, w: moveRegion.w, h: moveRegion.h };
  render();
  status(`moving selection to ${nx}, ${ny}`);
}

/**
 * Drops the selection where it was released. The preview already wrote the
 * pixels, so this only closes the undo entry and leaves the marquee on its new
 * home — ready to be dragged again from there.
 */
function finishMove(): void {
  if (moveRegion === null || selection === null) return;
  const { x, y, w, h } = selection;
  const moved = moveFrom === null || moveFrom.x !== x || moveFrom.y !== y;

  moveRegion = null;
  moveBase = null;
  moveFrom = null;
  moveGrab = null;

  // A grab that never travelled changed nothing, so it should not cost an undo.
  if (!moved) {
    discardStroke();
    status(`${w} × ${h} selection — drag inside it to move it`);
    return;
  }

  endStroke();
  syncFilmstrip();
  status(`moved ${w} × ${h} selection to ${x}, ${y}`);
}

/** Puts a drag back where it started, undo entry included. */
function cancelMove(): void {
  if (moveRegion === null || moveBase === null) return;

  doc.restore(moveBase);
  selection = moveFrom;
  moveRegion = null;
  moveBase = null;
  moveFrom = null;
  moveGrab = null;

  discardStroke();
  syncCanvasCursor(null);
  render();
  persist();
}

/** The marquee spanning the drag, in whole cells and clamped to the canvas. */
function selectionBetween(a: [number, number], b: [number, number]): Rect {
  const [ax, ay] = clampToDoc(a[0], a[1]);
  const [bx, by] = clampToDoc(b[0], b[1]);
  return {
    x: Math.min(ax, bx),
    y: Math.min(ay, by),
    w: Math.abs(bx - ax) + 1,
    h: Math.abs(by - ay) + 1,
  };
}

function frameOptions(select: HTMLSelectElement, chosen: number): void {
  select.textContent = '';
  frames.forEach((_, index) => {
    const option = document.createElement('option');
    option.value = String(index);
    option.textContent = index === frameIndex ? `Frame ${index + 1} (current)` : `Frame ${index + 1}`;
    select.appendChild(option);
  });
  select.value = String(Math.min(Math.max(chosen, 0), frames.length - 1));
}

function syncCopyMode(): void {
  copySingleRow.hidden = copyMode.value !== 'single';
  copyRangeRow.hidden = copyMode.value !== 'range';
}

function openCopyDialog(): void {
  if (selection === null) return;
  const { w, h } = selection;

  copySummary.textContent =
    `${w} × ${h} px from frame ${frameIndex + 1}. ` +
    'The region replaces the same area in each target, transparency included.';

  // Default to the next frame — copying onto the source alone does nothing.
  frameOptions(copyFrame, Math.min(frameIndex + 1, frames.length - 1));
  frameOptions(copyFrom, 0);
  frameOptions(copyTo, frames.length - 1);
  copyMode.value = frames.length === 1 ? 'single' : copyMode.value;
  syncCopyMode();
  copyDialog.showModal();
}

function targetsFromDialog(): number[] {
  if (copyMode.value === 'all') return frames.map((_, index) => index);
  if (copyMode.value === 'single') return [Number(copyFrame.value)];

  // Accept the range either way round rather than rejecting it.
  const from = Number(copyFrom.value);
  const to = Number(copyTo.value);
  const lo = Math.min(from, to);
  const hi = Math.max(from, to);
  const range: number[] = [];
  for (let index = lo; index <= hi; index++) range.push(index);
  return range;
}

/** Copies the marked region into every target frame, as one undo entry. */
function copySelectionTo(targets: number[]): void {
  if (selection === null) return;
  const { x, y, w, h } = selection;
  const source = doc;

  // Copying onto the source frame is a no-op, so it never counts as a target.
  const affected = [...new Set(targets)].filter(
    (index) => index !== frameIndex && index >= 0 && index < frames.length,
  );
  if (affected.length === 0) {
    return status('pick a frame other than this one to copy into');
  }

  pushHistory(captureFrames(affected));

  for (const index of affected) {
    const target = frames[index];
    for (let row = y; row < y + h; row++) {
      for (let column = x; column < x + w; column++) {
        target.set(column, row, source.get(column, row));
      }
    }
  }

  syncFilmstrip();
  render();
  persist();
  status(
    affected.length === 1
      ? `copied ${w} × ${h} region into frame ${affected[0] + 1}`
      : `copied ${w} × ${h} region into ${affected.length} frames`,
  );
}

copyMode.addEventListener('change', syncCopyMode);
el<HTMLButtonElement>('copy-cancel').addEventListener('click', () => {
  copyDialog.close();
  status('copy cancelled');
});
el<HTMLButtonElement>('copy-confirm').addEventListener('click', () => {
  copyDialog.close();
  copySelectionTo(targetsFromDialog());
});

function samePoint(a: [number, number], b: [number, number]): boolean {
  return a[0] === b[0] && a[1] === b[1];
}

/**
 * Redraws the in-progress polygon: the edges placed so far plus a rubber band to
 * the cursor. Hovering the start point previews the finished shape instead —
 * fill included — so what you see is what clicking commits.
 */
function previewPolygon(cursor: [number, number] | null): void {
  if (polygonBase === null || polygonPoints.length === 0) return;
  doc.restore(polygonBase);

  const closing =
    cursor !== null && samePoint(cursor, polygonPoints[0]) && polygonPoints.length >= 3;

  withMirror(() => {
    if (closing) {
      strokePolygon(toolContext, polygonPoints, true, shapeFill());
    } else {
      strokePolygon(
        toolContext,
        cursor === null ? polygonPoints : [...polygonPoints, cursor],
        false,
      );
    }
  });

  render();
  status(
    closing
      ? 'click to close the polygon'
      : `polygon: ${polygonPoints.length} point${polygonPoints.length === 1 ? '' : 's'} — click the ringed start point to close`,
  );
}

function addPolygonPoint(x: number, y: number): void {
  // Every vertex after the first is held on the first one's side of the mirror.
  const point =
    polygonPoints.length === 0 ? clampToDoc(x, y) : clampToHalf(x, y, polygonPoints[0]);

  if (polygonPoints.length === 0) {
    beginStroke();
    polygonBase = doc.snapshot();
    polygonPoints = [point];
    previewPolygon(point);
    return;
  }

  if (samePoint(point, polygonPoints[0])) {
    if (polygonPoints.length < 3) return status('a polygon needs at least 3 points to close');
    closePolygon();
    return;
  }

  // A repeat click on the vertex just placed would add a zero-length edge.
  if (samePoint(point, polygonPoints[polygonPoints.length - 1])) return;

  polygonPoints.push(point);
  previewPolygon(point);
}

function closePolygon(): void {
  if (polygonBase === null || polygonPoints.length < 3) return;
  const count = polygonPoints.length;

  doc.restore(polygonBase);
  withMirror(() => strokePolygon(toolContext, polygonPoints, true, shapeFill()));
  polygonPoints = [];
  polygonBase = null;

  render();
  endStroke();
  status(`polygon closed (${count} points)`);
}

/** Abandons an unfinished polygon, along with the undo entry it opened. */
function cancelPolygon(): void {
  if (polygonBase === null) return;
  doc.restore(polygonBase);
  polygonPoints = [];
  polygonBase = null;
  discardStroke();
  render();
  persist();
  status('polygon cancelled');
}

canvas.addEventListener('pointerdown', (event) => {
  // Clicking the canvas mid-preview stops on the frame shown rather than
  // painting onto whatever frame happened to be passing.
  if (isPlaying()) return stopPlayback(false);

  canvas.setPointerCapture(event.pointerId);
  // Painting banks any rotation still on the slider, so the two never share an
  // undo entry.
  finishRotation();
  const [x, y] = cellFromEvent(event);

  // The polygon spans a click sequence, so it manages its own stroke.
  if (tool === 'polygon') {
    addPolygonPoint(x, y);
    return;
  }

  // Both marquee tools are click-to-start, click-to-finish. Two clicks beat a
  // drag on a trackpad, and the rectangle can be adjusted freely in between.
  // Duplicate's second click opens the copy dialog; select's leaves the marquee
  // sitting there, and pressing inside it afterwards drags the pixels.
  if (isMarquee(tool)) {
    if (tool === 'select' && selectOrigin === null && insideSelection(x, y)) {
      beginMove(x, y);
      return;
    }

    if (selectOrigin === null) {
      selectOrigin = clampToDoc(x, y);
      selection = selectionBetween(selectOrigin, selectOrigin);
      render();
      status('click again to finish the selection');
      return;
    }

    selection = selectionBetween(selectOrigin, [x, y]);
    selectOrigin = null;
    render();
    if (tool === 'duplicate') {
      openCopyDialog();
    } else {
      syncCanvasCursor([x, y]);
      status(`${selection.w} × ${selection.h} selection — drag inside it to move it`);
    }
    return;
  }

  if (isDestructive(tool)) beginStroke();

  if (isShapeTool(tool)) {
    shapeOrigin = clampToDoc(x, y);
    shapeBase = doc.snapshot();
    previewShape(x, y);
    return;
  }

  lastCell = [x, y];
  paintAt(x, y);
});

canvas.addEventListener('pointermove', (event) => {
  const [x, y] = cellFromEvent(event);
  syncCanvasCursor([x, y]);

  if (moveRegion !== null) {
    previewMove(x, y);
    return;
  }

  // Between the two clicks the rectangle follows the cursor, button or not.
  if (selectOrigin !== null) {
    selection = selectionBetween(selectOrigin, [x, y]);
    render();
    status(`selection ${selection.w} × ${selection.h} — click to finish`);
    return;
  }

  if (polygonBase !== null && polygonPoints.length > 0) {
    previewPolygon(clampToHalf(x, y, polygonPoints[0]));
    return;
  }

  if (shapeOrigin !== null) {
    previewShape(x, y);
    return;
  }

  status(doc.contains(x, y) ? `${x}, ${y}` : 'ready');

  if (lastCell === null) return;
  const [px, py] = lastCell;
  if (px === x && py === y) return;

  // Fill and eyedropper are single-shot; only freehand tools follow the drag.
  if (tool === 'pencil' || tool === 'eraser') {
    withMirror(() => {
      for (const [lx, ly] of linePoints(px, py, x, y)) applyTool(tool, toolContext, lx, ly);
    });
    render();
  }
  lastCell = [x, y];
});

function releasePointer(): void {
  lastCell = null;
  shapeOrigin = null;
  shapeBase = null;

  // Releasing a dragged selection is what commits the move.
  if (moveRegion !== null) return finishMove();
  // A marquee in progress outlives the pointer: it ends on the next click.
  if (selectOrigin !== null) return;
  // A pending polygon outlives the pointer, so its stroke stays open.
  if (polygonBase !== null) return;
  endStroke();
}

canvas.addEventListener('pointerup', (event) => {
  releasePointer();
  // The marquee travelled with the pointer, so the hand may need to come back.
  syncCanvasCursor(cellFromEvent(event));
});
canvas.addEventListener('pointercancel', () => {
  releasePointer();
  syncCanvasCursor(null);
});
canvas.addEventListener('pointerleave', () => syncCanvasCursor(null));

// --- UI ----------------------------------------------------------------------

function buildTools(): void {
  for (const def of TOOLS) {
    const button = document.createElement('button');
    button.className = 'tool';
    button.dataset.tool = def.id;
    button.title = `${def.label} (${def.shortcut.toUpperCase()})`;
    const icon = document.createElement('span');
    icon.className = 'tool-icon';
    icon.textContent = def.icon;
    const label = document.createElement('span');
    label.textContent = def.label;
    button.append(icon, label);
    button.addEventListener('click', () => setTool(def.id));
    toolsEl.appendChild(button);
  }
  syncTools();
}

function syncTools(): void {
  for (const button of toolsEl.querySelectorAll<HTMLButtonElement>('.tool')) {
    button.classList.toggle('active', button.dataset.tool === tool);
  }
  // Both sizes stay editable; the one that isn't in play is dimmed. Shapes
  // stroke with the pencil width, so they light up that field too.
  pencilSizeField.classList.toggle('muted', tool === 'eraser' || !hasBrushSize(tool));
  eraserSizeField.hidden = tool !== 'eraser';
  // Fill only means something for closed shapes, so the section comes and goes
  // with the rectangle and oval tools rather than sitting there dimmed.
  shapeSection.hidden = !hasShapeFill(tool);
}

function setTool(next: ToolId): void {
  if (next !== tool) {
    cancelPolygon();
    clearSelection();
  }
  tool = next;
  syncTools();
  syncCanvasCursor(null);
  const size = toolContext.size;
  status(hasBrushSize(next) ? `${next} ${size} × ${size}` : next);
}

// --- mirror ------------------------------------------------------------------

function syncMirror(): void {
  mirrorTool.classList.toggle('active', mirrorOn);
  mirrorTool.setAttribute('aria-pressed', String(mirrorOn));
  mirrorAxisField.hidden = !mirrorOn;
  mirrorHint.hidden = !mirrorOn;
  mirrorAxisSelect.value = mirrorAxis;
  render();
}

/**
 * Turning the mirror on or moving its axis changes which half a shape is held
 * in, so any shape still being placed is dropped rather than half-confined.
 */
function retargetMirror(describe: string): void {
  cancelPolygon();
  syncMirror();
  persistSettings();
  status(describe);
}

function toggleMirror(): void {
  mirrorOn = !mirrorOn;
  retargetMirror(mirrorOn ? `mirror on — ${mirrorAxis} axis` : 'mirror off');
}

mirrorTool.addEventListener('click', toggleMirror);

mirrorAxisSelect.addEventListener('change', () => {
  mirrorAxis = mirrorAxisSelect.value === 'horizontal' ? 'horizontal' : 'vertical';
  retargetMirror(`mirror on — ${mirrorAxis} axis`);
});

// --- image import ------------------------------------------------------------

function importOptions(): { mode: FitMode; snapToPalette: boolean } {
  return {
    mode: importFit.value === 'crop' ? 'crop' : 'fit',
    snapToPalette: importSnap.checked,
  };
}

/**
 * Converts an image file into the frame being edited. The whole import is one
 * undo entry, so a framing choice that didn't work out costs one ⌘Z.
 */
async function importImage(file: File): Promise<void> {
  if (!isImageFile(file)) return status(`${file.name} is not an image file`);

  stopPlayback(false);
  cancelPolygon();
  finishRotation();
  clearSelection();
  status(`reading ${file.name}…`);

  let frame: Uint8ClampedArray;
  try {
    const bitmap = await fileToBitmap(file);
    // Grid size is read after the decode, so a resize meanwhile can't leave the
    // buffer the wrong length for the frame it's about to replace.
    frame = resampleToGrid(bitmap, doc.width, doc.height, importOptions());
  } catch {
    return status(`could not read ${file.name} — try a PNG, JPEG or WebP`);
  }

  beginStroke();
  doc.restore(frame);
  endStroke();
  syncFilmstrip();
  render();

  const colors = countColors(frame);
  status(
    `imported ${file.name} — ${doc.width} × ${doc.height}, ${colors} color${colors === 1 ? '' : 's'}`,
  );
}

importButton.addEventListener('click', () => importFile.click());

importFile.addEventListener('change', () => {
  const file = importFile.files?.[0];
  // Cleared first, so picking the same file twice still fires a change.
  importFile.value = '';
  if (file) void importImage(file);
});

for (const control of [importFit, importSnap]) {
  control.addEventListener('change', () => {
    persistSettings();
    const { mode, snapToPalette } = importOptions();
    status(`import: ${mode}${snapToPalette ? ', snapped to the palette' : ''}`);
  });
}

/** Whether a drag carries real files; a URL dragged from another page does not. */
function carriesFiles(transfer: DataTransfer | null): boolean {
  return transfer !== null && [...transfer.types].includes('Files');
}

for (const type of ['dragenter', 'dragover'] as const) {
  stage.addEventListener(type, (event) => {
    if (!carriesFiles(event.dataTransfer)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    stage.classList.add('dropping');
  });
}

stage.addEventListener('dragleave', (event) => {
  // Crossing into a child fires dragleave too; only a real exit clears the hint.
  if (event.relatedTarget instanceof Node && stage.contains(event.relatedTarget)) return;
  stage.classList.remove('dropping');
});

stage.addEventListener('drop', (event) => {
  event.preventDefault();
  stage.classList.remove('dropping');

  const files = event.dataTransfer?.files;
  if (!files || files.length === 0) return status('drop an image file from your computer');
  if (files.length > 1) status(`${files.length} files dropped — importing ${files[0].name}`);
  void importImage(files[0]);
});

// A file dropped anywhere else would navigate away from the editor, taking any
// unsaved art with it, so the window swallows those drops without acting.
window.addEventListener('dragover', (event) => {
  if (carriesFiles(event.dataTransfer)) event.preventDefault();
});

window.addEventListener('drop', (event) => {
  if (!carriesFiles(event.dataTransfer)) return;
  event.preventDefault();
  if (event.target instanceof Node && stage.contains(event.target)) return;
  status('drop the image onto the canvas to import it');
});

function readBrushSize(select: HTMLSelectElement, fallback: BrushSize): BrushSize {
  const value = Number(select.value);
  return isBrushSize(value) ? value : fallback;
}

function buildBrushSizes(): void {
  for (const select of [pencilSizeSelect, eraserSizeSelect]) {
    for (const size of BRUSH_SIZES) {
      const option = document.createElement('option');
      option.value = String(size);
      option.textContent = `${size} × ${size}`;
      select.appendChild(option);
    }
  }

  pencilSizeSelect.value = String(pencilSize);
  eraserSizeSelect.value = String(eraserSize);

  pencilSizeSelect.addEventListener('change', () => {
    pencilSize = readBrushSize(pencilSizeSelect, pencilSize);
    persistSettings();
    status(`pencil ${pencilSize} × ${pencilSize}`);
  });

  eraserSizeSelect.addEventListener('change', () => {
    eraserSize = readBrushSize(eraserSizeSelect, eraserSize);
    persistSettings();
    status(`eraser ${eraserSize} × ${eraserSize}`);
  });
}

/**
 * Fills a container with swatches; `onPick` decides what a click means. Saved
 * colors carry the removal gesture, which the built-in palette must not: those
 * are the app's, not the user's, and cannot be taken away.
 */
function buildSwatches(
  container: HTMLElement,
  colors: string[],
  onPick: (hex: string) => void,
  removable = false,
): void {
  container.textContent = '';
  for (const hex of colors) {
    const swatch = document.createElement('button');
    swatch.type = 'button';
    swatch.className = removable ? 'swatch custom' : 'swatch';
    swatch.dataset.hex = hex;
    swatch.style.background = hex;
    swatch.title = removable ? `${hex} — right-click to remove` : hex;
    swatch.addEventListener('click', () => onPick(hex));
    if (removable) {
      swatch.addEventListener('contextmenu', (event) => {
        event.preventDefault();
        removeSwatch(hex);
      });
    }
    container.appendChild(swatch);
  }
}

function buildPalette(): void {
  const pickColor = (hex: string) => {
    setColor(hexToRgba(hex));
    if (tool === 'eraser') setTool('pencil');
  };
  const pickFill = (hex: string) => {
    shapeFillColor.value = hex;
    syncShapeFill();
  };

  buildSwatches(paletteEl, DEFAULT_PALETTE, pickColor);
  buildSwatches(customPalette, customSwatches, pickColor, true);
  buildSwatches(shapeFillPalette, DEFAULT_PALETTE, pickFill);
  buildSwatches(shapeFillCustomPalette, customSwatches, pickFill, true);

  // An empty row would only be a gap, so it stays away until there's a color in
  // it. The fill copy also waits on the fill mode that reveals its palette.
  customPalette.hidden = customSwatches.length === 0;
  shapeFillCustomPalette.hidden = customSwatches.length === 0 || shapeFillPalette.hidden;
  if (!shapeFillPalette.hidden) syncShapeFillSwatches();
}

/** Marks the swatch matching the current custom fill, if a palette holds one. */
function syncShapeFillSwatches(): void {
  const current = shapeFillColor.value.toLowerCase();
  for (const container of [shapeFillPalette, shapeFillCustomPalette]) {
    for (const swatch of container.querySelectorAll<HTMLButtonElement>('.swatch')) {
      swatch.classList.toggle('selected', swatch.dataset.hex?.toLowerCase() === current);
    }
  }
}

// --- saved swatches ----------------------------------------------------------

/** The user's own colors, newest last. Loaded once at boot. */
let customSwatches: string[] = loadSwatches();

function loadSwatches(): string[] {
  try {
    return parseSwatches(localStorage.getItem(SWATCHES_KEY));
  } catch {
    return []; // storage can be barred outright; the palette still works
  }
}

function persistSwatches(): void {
  try {
    localStorage.setItem(SWATCHES_KEY, JSON.stringify(customSwatches));
  } catch {
    /* saved colors are a convenience; ignore quota or private-mode failures */
  }
}

/** Saves the color in the picker, unless some palette already offers it. */
function saveSwatch(): void {
  const hex = colorInput.value.toLowerCase();
  if (DEFAULT_PALETTE.includes(hex) || customSwatches.includes(hex)) {
    return status(`${hex} is already in the palette`);
  }

  const full = customSwatches.length === MAX_CUSTOM_SWATCHES;
  customSwatches = withSwatch(customSwatches, hex);
  persistSwatches();
  buildPalette();
  status(full ? `saved ${hex} — the oldest swatch made way for it` : `saved ${hex}`);
}

function removeSwatch(hex: string): void {
  const next = withoutSwatch(customSwatches, hex);
  if (next === customSwatches) return;

  customSwatches = next;
  persistSwatches();
  buildPalette();
  status(`removed ${hex}`);
}

saveSwatchButton.addEventListener('click', saveSwatch);

function setColor(next: RGBA): void {
  color = next;
  currentSwatch.style.background = rgbaToCss(next);
  colorInput.value = rgbaToHex(next);
}

function setDocSize(size: number): void {
  stopPlayback(false);
  cancelPolygon();
  finishRotation();
  clearSelection();
  // Frames share one canvas size, so resizing starts a fresh animation.
  frames = [new PixelDoc(size, size)];
  undoStack.length = 0;
  redoStack.length = 0;
  buildFilmstrip();
  showFrame(0);
  persist();
  status(`new ${size} × ${size} canvas`);
}

colorInput.addEventListener('input', () => setColor(hexToRgba(colorInput.value)));

function applyBackground(): void {
  const choice = backgroundSelect.value;
  backgroundColor.hidden = choice !== 'custom';
  background =
    choice === 'transparent' ? null : choice === 'custom' ? backgroundColor.value : choice;
  render();
}

function syncBackground(): void {
  applyBackground();
  persistSettings();
  status(background === null ? 'transparent background' : `background ${background}`);
}

/**
 * Resolved at draw time rather than cached, so "Brush color" follows the
 * current color and a custom fill survives palette clicks.
 */
function shapeFill(): RGBA | null {
  const choice = shapeFillSelect.value;
  if (choice === 'none') return null;
  return choice === 'custom' ? hexToRgba(shapeFillColor.value) : color;
}

function applyShapeFill(): void {
  const custom = shapeFillSelect.value === 'custom';
  shapeFillColor.hidden = !custom;
  shapeFillPalette.hidden = !custom;
  shapeFillCustomPalette.hidden = !custom || customSwatches.length === 0;
  if (custom) syncShapeFillSwatches();
}

function syncShapeFill(): void {
  applyShapeFill();
  persistSettings();
  const fill = shapeFill();
  status(fill === null ? 'shapes: outline only' : `shape fill ${rgbaToHex(fill)}`);
}

shapeFillSelect.addEventListener('change', syncShapeFill);
shapeFillColor.addEventListener('input', syncShapeFill);

backgroundSelect.addEventListener('change', syncBackground);
backgroundColor.addEventListener('input', syncBackground);

gridToggle.addEventListener('change', () => {
  showGrid = gridToggle.checked;
  render();
});

/**
 * Applies `angle` to the pixels as they were before this rotation began, so
 * scrubbing the slider re-rotates the original rather than compounding the
 * resampling of whatever the last frame produced.
 */
function previewRotation(angle: number): void {
  stopPlayback();
  cancelPolygon();
  if (rotateBase === null) {
    beginStroke();
    rotateBase = doc.snapshot();
  }
  doc.data.set(rotate(new PixelDoc(doc.width, doc.height, rotateBase), angle).data);
  rotateValue.textContent = `${angle}°`;
  render();
  status(`rotated ${angle}°`);
}

/**
 * Banks a pending rotation: the art keeps it and the slider returns to zero, so
 * the next drag starts from the rotated art. A no-op when nothing is pending.
 */
function finishRotation(): void {
  if (rotateBase === null) return;
  rotateBase = null;
  rotateInput.value = '0';
  rotateValue.textContent = '0°';
  endStroke();
}

rotateInput.addEventListener('input', () => previewRotation(Number(rotateInput.value)));
// Held open through the whole scrub (pointer and keyboard alike) and banked when
// focus leaves, so a slider still mid-adjustment never compounds.
rotateInput.addEventListener('blur', finishRotation);

for (const button of document.querySelectorAll<HTMLButtonElement>('.rotate-presets button')) {
  button.addEventListener('click', () => {
    finishRotation();
    previewRotation(Number(button.dataset.angle));
    finishRotation();
  });
}

zoomInput.addEventListener('input', () => {
  zoom = Number(zoomInput.value);
  zoomValue.textContent = `${zoom}×`;
  render();
});

sizeSelect.addEventListener('change', () => {
  const size = Number(sizeSelect.value);
  const blank = frames.every((frame) => frame.data.every((channel) => channel === 0));
  const warning =
    frames.length > 1
      ? `Start a new ${size} × ${size} canvas? All ${frames.length} frames will be lost.`
      : `Start a new ${size} × ${size} canvas? Current art will be lost.`;
  if (!blank && !confirm(warning)) {
    sizeSelect.value = String(doc.width);
    return;
  }
  setDocSize(size);
});

el<HTMLButtonElement>('undo').addEventListener('click', undo);
el<HTMLButtonElement>('redo').addEventListener('click', redo);

el<HTMLButtonElement>('clear').addEventListener('click', () => {
  stopPlayback();
  if (!confirm('Clear the canvas?')) return;
  cancelPolygon();
  finishRotation();
  beginStroke();
  doc.clear();
  endStroke();
  render();
  status('cleared');
});

/** Suggests the last name you used, falling back to one describing the export. */
function suggestedFilename(scale: number): string {
  if (lastFilename) {
    // Keep a per-frame suffix current instead of saving frame 3 over frame 1.
    const base = lastFilename.replace(/-frame\d+$/, '');
    return frames.length > 1 ? `${base}-frame${frameIndex + 1}` : base;
  }
  const stem = `pixelart-${doc.width}x${doc.height}@${scale}x`;
  return frames.length > 1 ? `${stem}-frame${frameIndex + 1}` : stem;
}

/**
 * Trims the name down to something a browser download will accept: no path
 * separators, no control characters, no redundant extension the caller would double up.
 */
function sanitizeFilename(input: string, fallback: string): string {
  const cleaned = input
    .replace(/\.(png|gif)$/i, '')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '')
    .replace(/^\.+/, '')
    .trim();
  return cleaned || fallback;
}

/** Shared name prompt: PNG export and the animation library both use it. */
function promptForName(options: {
  title: string;
  label: string;
  value: string;
  hint: string;
  suffix?: string;
}): Promise<string | null> {
  saveTitle.textContent = options.title;
  saveLabel.textContent = options.label;
  saveHint.textContent = options.hint;
  saveSuffix.textContent = options.suffix ?? '';
  saveSuffix.hidden = !options.suffix;
  saveName.value = options.value;

  saveDialog.returnValue = '';
  saveDialog.showModal();
  saveName.focus();
  saveName.select();

  return new Promise((resolve) => {
    saveDialog.addEventListener(
      'close',
      // Cancel and Esc both leave returnValue empty.
      () => resolve(saveDialog.returnValue === 'save' ? saveName.value : null),
      { once: true },
    );
  });
}

async function askForFilename(suggested: string, hint: string): Promise<string | null> {
  const entered = await promptForName({
    title: 'Export PNG',
    label: 'File name',
    value: suggested,
    hint,
    suffix: '.png',
  });
  return entered === null ? null : sanitizeFilename(entered, suggested);
}

el<HTMLButtonElement>('save-cancel').addEventListener('click', () => saveDialog.close());

el<HTMLButtonElement>('export').addEventListener('click', async () => {
  stopPlayback();
  const scale = Number(exportScale.value);
  const name = await askForFilename(
    suggestedFilename(scale),
    `${doc.width} × ${doc.height} at ${scale}× — ${
      background === null ? 'transparent background' : `background ${background}`
    }`,
  );
  if (name === null) return status('save cancelled');

  lastFilename = name;
  persistSettings();

  downloadBlob(await toPngBlob(doc, scale, background), `${name}.png`);
  status(`saved ${name}.png at ${scale}×${background === null ? ' with transparency' : ''}`);
});

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

el<HTMLButtonElement>('export-animation').addEventListener('click', () => {
  stopPlayback();
  cancelPolygon();
  finishRotation();
  exportDialog.showModal();
});

el<HTMLButtonElement>('export-cancel').addEventListener('click', () => exportDialog.close());
el<HTMLButtonElement>('export-frames').addEventListener('click', () => {
  exportDialog.close();
  void exportSpriteSheet();
});
el<HTMLButtonElement>('export-gif').addEventListener('click', () => {
  exportDialog.close();
  void exportGif();
});

/** The start of a suggested name for anything holding the whole animation. */
function animationStem(): string {
  return (projectName || 'pixelart').trim().replace(/\s+/g, '-');
}

async function exportSpriteSheet(): Promise<void> {
  const scale = Number(exportScale.value);
  const sheetWidth = doc.width * scale * frames.length;
  if (sheetWidth > MAX_SHEET_PX) {
    return status(
      `sheet would be ${sheetWidth}px wide — lower the export scale (max ${MAX_SHEET_PX}px)`,
    );
  }

  const suggested = `${animationStem()}-sheet-${doc.width}x${doc.height}-${frames.length}frames`;
  const entered = await promptForName({
    title: 'Export sprite sheet',
    label: 'File name',
    value: suggested,
    hint: `${frameWord(frames.length)} in a row at ${scale}× — ${sheetWidth} × ${doc.height * scale}px, ${doc.width * scale}px per frame`,
    suffix: '.png',
  });
  if (entered === null) return status('export cancelled');

  const name = sanitizeFilename(entered, suggested);
  try {
    downloadBlob(await toSpriteSheetBlob(frames, scale, background), `${name}.png`);
  } catch {
    return status('could not build the sprite sheet');
  }
  status(`exported ${frameWord(frames.length)} as ${name}.png`);
}

async function exportGif(): Promise<void> {
  const scale = Number(exportScale.value);
  const fps = Number(fpsSelect.value);
  const suggested = `${animationStem()}-${doc.width}x${doc.height}-${fps}fps`;
  const entered = await promptForName({
    title: 'Export animated GIF',
    label: 'File name',
    value: suggested,
    hint: `${frameWord(frames.length)} at ${fps} fps, looping — ${doc.width * scale} × ${doc.height * scale}px`,
    suffix: '.gif',
  });
  if (entered === null) return status('export cancelled');

  const name = sanitizeFilename(entered, suggested);
  try {
    const bytes = encodeGif(frames, {
      scale,
      fps,
      background: background === null ? null : hexToRgba(background),
    });
    downloadBlob(new Blob([bytes], { type: 'image/gif' }), `${name}.gif`);
  } catch {
    return status('could not build the GIF');
  }
  status(`exported ${frameWord(frames.length)} as ${name}.gif`);
}

window.addEventListener('keydown', (event) => {
  // Typing in a field owns every key.
  if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) {
    return;
  }

  // A focused button owns only its activation keys — otherwise clicking any
  // button would silently disable every shortcut until focus moved elsewhere.
  if (event.target instanceof HTMLButtonElement && (event.key === ' ' || event.key === 'Enter')) {
    return;
  }

  if (event.key === ' ') {
    event.preventDefault();
    togglePlayback();
    return;
  }

  // Left/right match the strip's direction; up/down still work out of habit.
  const frameStep: Record<string, number> = {
    ArrowLeft: -1,
    ArrowUp: -1,
    ArrowRight: 1,
    ArrowDown: 1,
  };
  if (event.key in frameStep) {
    event.preventDefault();
    selectFrame(frameIndex + frameStep[event.key]);
    return;
  }

  if (event.key === 'Escape' && polygonBase !== null) {
    event.preventDefault();
    cancelPolygon();
    return;
  }

  // Mid-drag, Escape means "put it back", not "forget the selection".
  if (event.key === 'Escape' && moveRegion !== null) {
    event.preventDefault();
    cancelMove();
    status('move cancelled');
    return;
  }

  if (event.key === 'Escape' && selection !== null) {
    event.preventDefault();
    clearSelection();
    status('selection cleared');
    return;
  }

  if (event.key === 'Enter' && polygonBase !== null) {
    event.preventDefault();
    if (polygonPoints.length < 3) return status('a polygon needs at least 3 points to close');
    closePolygon();
    return;
  }

  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
    event.preventDefault();
    void saveToLibrary();
    return;
  }

  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') {
    event.preventDefault();
    event.shiftKey ? redo() : undo();
    return;
  }

  // Mirror is a modifier, not one of the TOOLS, so it carries its own key.
  if (event.key.toLowerCase() === 'x' && !event.metaKey && !event.ctrlKey) {
    event.preventDefault();
    toggleMirror();
    return;
  }

  const match = TOOLS.find((def) => def.shortcut === event.key.toLowerCase());
  if (match) setTool(match.id);
});

// --- persistence -------------------------------------------------------------

/**
 * Writes the working state without touching the dirty flag — for changes that
 * are worth restoring but aren't edits, like moving to another frame.
 */
function writeWork(): void {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        width: doc.width,
        height: doc.height,
        index: frameIndex,
        frames: frames.map((frame) => encodeFrame(frame.data)),
      }),
    );
  } catch {
    // Many frames at 128px can outgrow the storage quota.
    status('could not save locally — try fewer frames or a smaller canvas');
  }
}

/** Autosaves an edit, which also means the library copy is now out of date. */
function persist(): void {
  if (!dirty) {
    dirty = true;
    syncProjectName();
    persistSettings();
  }
  writeWork();
}

function persistSettings(): void {
  try {
    localStorage.setItem(
      SETTINGS_KEY,
      JSON.stringify({
        background: backgroundSelect.value,
        backgroundColor: backgroundColor.value,
        filename: lastFilename,
        pencilSize,
        eraserSize,
        mirror: mirrorOn,
        mirrorAxis,
        importFit: importFit.value,
        importSnap: importSnap.checked,
        shapeFill: shapeFillSelect.value,
        shapeFillColor: shapeFillColor.value,
        fps: fpsSelect.value,
        projectId,
        projectName,
        dirty,
      }),
    );
  } catch {
    /* settings are a convenience; ignore quota or private-mode failures */
  }
}

function loadSettings(): void {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw) as {
      background?: string;
      backgroundColor?: string;
      filename?: string;
      pencilSize?: number;
      eraserSize?: number;
      mirror?: boolean;
      mirrorAxis?: string;
      importFit?: string;
      importSnap?: boolean;
      shapeFill?: string;
      shapeFillColor?: string;
      fps?: string;
      projectId?: string | null;
      projectName?: string;
      dirty?: boolean;
    };
    if (saved.fps) fpsSelect.value = saved.fps;
    projectId = saved.projectId ?? null;
    projectName = saved.projectName ?? '';
    dirty = saved.dirty ?? false;
    if (saved.shapeFillColor) shapeFillColor.value = saved.shapeFillColor;
    if (saved.shapeFill) shapeFillSelect.value = saved.shapeFill;
    if (saved.backgroundColor) backgroundColor.value = saved.backgroundColor;
    if (saved.background) backgroundSelect.value = saved.background;
    if (saved.filename) lastFilename = saved.filename;
    if (saved.pencilSize !== undefined && isBrushSize(saved.pencilSize)) {
      pencilSize = saved.pencilSize;
    }
    if (saved.eraserSize !== undefined && isBrushSize(saved.eraserSize)) {
      eraserSize = saved.eraserSize;
    }
    if (saved.importFit === 'fit' || saved.importFit === 'crop') importFit.value = saved.importFit;
    importSnap.checked = saved.importSnap ?? false;
    if (saved.mirrorAxis === 'horizontal' || saved.mirrorAxis === 'vertical') {
      mirrorAxis = saved.mirrorAxis;
    }
    mirrorOn = saved.mirror ?? false;
  } catch {
    /* fall back to the transparent default */
  }
}

/** Always returns at least one frame. `data` is the pre-animation save format. */
function loadFrames(): PixelDoc[] {
  const blank = () => [new PixelDoc(32, 32)];
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return blank();

    const saved = JSON.parse(raw) as {
      width: number;
      height: number;
      data?: string;
      frames?: string[];
      index?: number;
    };
    const encoded = saved.frames ?? (saved.data ? [saved.data] : []);
    const expected = saved.width * saved.height * 4;

    const loaded: PixelDoc[] = [];
    for (const entry of encoded) {
      const bytes = decodeFrame(entry, expected);
      if (bytes === null) return blank(); // a size mismatch would corrupt the strip
      loaded.push(new PixelDoc(saved.width, saved.height, bytes));
    }
    if (loaded.length === 0) return blank();

    pendingFrameIndex = Math.min(Math.max(saved.index ?? 0, 0), loaded.length - 1);
    return loaded;
  } catch {
    return blank();
  }
}

// --- boot --------------------------------------------------------------------

function render(): void {
  paintThumb(frameIndex);
  renderer.render(doc, {
    zoom,
    showGrid,
    background,
    marker: polygonPoints.length > 0 ? polygonPoints[0] : null,
    selection,
    mirror: mirrorOn ? mirrorAxis : null,
  });
}

function status(message: string): void {
  statusEl.textContent = message;
}

loadSettings(); // before the controls are built, so they render the saved state
syncProjectName();
buildTools();
buildBrushSizes();
buildPalette();
setColor(color);
zoomValue.textContent = `${zoom}×`;
applyShapeFill();
syncMirror();
buildFilmstrip();
showFrame(pendingFrameIndex);
applyBackground();
