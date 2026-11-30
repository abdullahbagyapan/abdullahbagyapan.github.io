const PYODIDE_BASE = 'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/';
const WORKSPACE_DIR = '/workspace';
const MAX_OUTPUT_CHARS = 100_000;
const MAX_IMAGES_PER_RUN = 8;

let pyodidePromise = null;
const loadedPackages = new Set();
const assetCache = new Map();

let sleepView = null;
try {
  const mem = new WebAssembly.Memory({ shared: true, initial: 1, maximum: 1 });
  sleepView = new Int32Array(mem.buffer);
} catch {
  sleepView = null;
}

function workerSleepMs(ms) {
  if (ms <= 0) return;
  if (sleepView && typeof Atomics !== 'undefined' && typeof Atomics.wait === 'function') {
    try {
      Atomics.wait(sleepView, 0, 0, ms);
      return;
    } catch {
      // Fall through to monotonic wait.
    }
  }
  const end = performance.now() + ms;
  while (performance.now() < end) {
    // Busy-wait fallback inside worker thread (interruptible via worker.terminate()).
  }
}

function sanitizeRelPath(name) {
  const cleaned = String(name || 'main.py')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  const parts = cleaned.split('/').filter((part) => part && part !== '.' && part !== '..');
  return parts.length > 0 ? parts.join('/') : 'main.py';
}

function clearWorkspaceDir(FS, dir) {
  if (!FS.analyzePath(dir).exists) {
    FS.mkdir(dir);
    return;
  }
  for (const entry of FS.readdir(dir)) {
    if (entry === '.' || entry === '..') continue;
    const fullPath = `${dir}/${entry}`;
    const stat = FS.stat(fullPath);
    if (FS.isDir(stat.mode)) {
      clearWorkspaceDir(FS, fullPath);
      FS.rmdir(fullPath);
    } else {
      FS.unlink(fullPath);
    }
  }
}

function ensureParentDirs(FS, relPath) {
  const segments = relPath.split('/');
  let current = WORKSPACE_DIR;
  for (let i = 0; i < segments.length - 1; i++) {
    current = `${current}/${segments[i]}`;
    if (!FS.analyzePath(current).exists) {
      FS.mkdir(current);
    }
  }
}

async function fetchAssetBytes(src) {
  if (typeof src !== 'string' || !src.startsWith('/') || src.startsWith('//')) {
    throw new Error(`Disallowed asset path: ${src}`);
  }
  if (assetCache.has(src)) return assetCache.get(src);
  const res = await fetch(src);
  if (!res.ok) {
    throw new Error(`Failed to fetch workspace asset "${src}" (${res.status})`);
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  assetCache.set(src, bytes);
  return bytes;
}

async function writeWorkspaceFiles(pyodide, files, assets) {
  const { FS } = pyodide;
  clearWorkspaceDir(FS, WORKSPACE_DIR);

  if (Array.isArray(assets)) {
    for (const asset of assets) {
      if (!asset?.name || !asset?.src) continue;
      const rel = sanitizeRelPath(asset.name);
      ensureParentDirs(FS, rel);
      const bytes = await fetchAssetBytes(asset.src);
      FS.writeFile(`${WORKSPACE_DIR}/${rel}`, bytes);
    }
  }

  for (const file of files) {
    const rel = sanitizeRelPath(file.name);
    ensureParentDirs(FS, rel);
    FS.writeFile(`${WORKSPACE_DIR}/${rel}`, file.code, { encoding: 'utf8' });
  }
}

function formatPythonError(err) {
  const raw = err && typeof err === 'object' && 'message' in err ? String(err.message) : String(err);
  const wsIndex = raw.indexOf(`  File "${WORKSPACE_DIR}/`);
  if (wsIndex !== -1) {
    return `Traceback (most recent call last):\n${raw.slice(wsIndex).replaceAll(`${WORKSPACE_DIR}/`, '')}`;
  }
  const execIndex = raw.indexOf('  File "<exec>"');
  if (execIndex !== -1) {
    return `Traceback (most recent call last):\n${raw.slice(execIndex)}`;
  }
  return raw;
}

async function ensurePyodide(id, packages) {
  if (!pyodidePromise) {
    self.postMessage({
      type: 'status',
      id,
      message: 'loading python runtime (first run only)...',
    });
    pyodidePromise = (async () => {
      const { loadPyodide } = await import(`${PYODIDE_BASE}pyodide.mjs`);
      const pyodide = await loadPyodide({ indexURL: PYODIDE_BASE });

      // Patch time.sleep so stdout flushes before pausing and sleeps work
      // inside a Web Worker even without cross-origin isolation headers.
      pyodide.globals.set('__worker_sleep_ms', workerSleepMs);
      pyodide.runPython(`
import sys, time

def _pyodide_sleep(seconds, _sleep=__worker_sleep_ms):
    sys.stdout.flush()
    sys.stderr.flush()
    if seconds > 0:
        _sleep(float(seconds) * 1000.0)

time.sleep = _pyodide_sleep
del _pyodide_sleep, __worker_sleep_ms
`);

      return pyodide;
    })().catch((err) => {
      pyodidePromise = null;
      throw err;
    });
  }

  const pyodide = await pyodidePromise;

  const missing = (packages || []).filter((pkg) => pkg && !loadedPackages.has(pkg));
  if (missing.length > 0) {
    self.postMessage({
      type: 'status',
      id,
      message: `loading ${missing.join(', ')}...`,
    });
    await pyodide.loadPackage(missing, {
      messageCallback: () => {},
    });
    for (const pkg of missing) loadedPackages.add(pkg);
  }

  return pyodide;
}

self.onmessage = async (event) => {
  const { type, id, code, files, assets, entrypoint, packages } = event.data || {};
  if (type !== 'run') return;

  try {
    const pyodide = await ensurePyodide(id, packages);

    const normalizedFiles =
      Array.isArray(files) && files.length > 0
        ? files.map((file) => ({
            name: sanitizeRelPath(file.name),
            code: String(file.code ?? ''),
          }))
        : [{ name: sanitizeRelPath(entrypoint || 'main.py'), code: String(code ?? '') }];

    const safeEntry = sanitizeRelPath(entrypoint || normalizedFiles[0].name);
    const entryFile =
      normalizedFiles.find((file) => file.name === safeEntry) || normalizedFiles[0];
    const entryPath = `${WORKSPACE_DIR}/${entryFile.name}`;

    await writeWorkspaceFiles(pyodide, normalizedFiles, assets);

    const allSource = normalizedFiles.map((file) => file.code).join('\n');
    const importProbeSource = /\bshow_image\b/.test(allSource)
      ? `${allSource}\nfrom PIL import Image\n`
      : allSource;
    await pyodide.loadPackagesFromImports(importProbeSource, {
      messageCallback: (msg) => {
        if (typeof msg === 'string' && msg.toLowerCase().startsWith('loading ')) {
          self.postMessage({ type: 'status', id, message: msg.toLowerCase() });
        }
      },
      errorCallback: () => {},
    });

    pyodide.runPython(`
def _prepare_workspace():
    import importlib, os, sys
    ws = "${WORKSPACE_DIR}"
    if ws not in sys.path:
        sys.path.insert(0, ws)
    elif sys.path[0] != ws:
        sys.path.remove(ws)
        sys.path.insert(0, ws)
    os.chdir(ws)
    for name, mod in list(sys.modules.items()):
        mod_file = getattr(mod, "__file__", None) or ""
        if mod_file.startswith(ws + "/"):
            del sys.modules[name]
    importlib.invalidate_caches()

_prepare_workspace()
del _prepare_workspace
`);

    let outputChars = 0;
    let truncated = false;
    const emitStream = (stream, line) => {
      if (truncated) return;
      const chunk = `${line}\n`;
      if (outputChars + chunk.length > MAX_OUTPUT_CHARS) {
        truncated = true;
        self.postMessage({
          type: 'stderr',
          id,
          text: '\n[output truncated after 100 KB]\n',
        });
        return;
      }
      outputChars += chunk.length;
      self.postMessage({ type: stream, id, text: chunk });
    };

    let emittedImages = 0;
    const emitImage = (title, dataUrl) => {
      if (emittedImages >= MAX_IMAGES_PER_RUN) return;
      if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/png;base64,')) return;
      emittedImages += 1;
      self.postMessage({
        type: 'image',
        id,
        title: String(title || ''),
        dataUrl,
      });
    };

    pyodide.setStdout({
      batched: (line) => emitStream('stdout', line),
    });
    pyodide.setStderr({
      batched: (line) => emitStream('stderr', line),
    });

    self.postMessage({ type: 'running', id });
    const startedAt = performance.now();

    const namespace = pyodide.globals.get('dict')();
    namespace.set('__name__', '__main__');
    namespace.set('__file__', entryPath);
    namespace.set('__emit_image', emitImage);

    // Expose show_image(img, title="") for rendering PIL images, paths, or NumPy arrays.
    pyodide.runPython(
      `
def show_image(img, title="", _emit=__emit_image):
    import base64
    import io
    import numpy as np
    from PIL import Image

    if isinstance(img, str):
        pil_img = Image.open(img)
    elif isinstance(img, Image.Image):
        pil_img = img
    else:
        arr = np.asarray(img)
        if arr.ndim == 3 and arr.shape[2] == 1:
            arr = arr[:, :, 0]
        if arr.dtype != np.uint8:
            arr = arr.astype(np.float64)
            lo, hi = float(arr.min()), float(arr.max())
            if hi > lo:
                if lo >= 0.0:
                    arr = (arr / hi) * 255.0
                else:
                    arr = ((arr - lo) / (hi - lo)) * 255.0
            else:
                arr = np.zeros_like(arr)
            arr = np.clip(arr, 0, 255).astype(np.uint8)
        pil_img = Image.fromarray(arr)

    buf = io.BytesIO()
    pil_img.save(buf, format="PNG")
    b64 = base64.b64encode(buf.getvalue()).decode("ascii")
    _emit(str(title), "data:image/png;base64," + b64)

del __emit_image
`,
      { globals: namespace },
    );

    try {
      await pyodide.runPythonAsync(entryFile.code, {
        globals: namespace,
        filename: entryPath,
      });
    } finally {
      try {
        pyodide.runPython('import sys; sys.stdout.flush(); sys.stderr.flush()');
      } catch {
        // Ignore flush errors if interpreter is unwinding.
      }
      namespace.destroy();
    }

    const elapsedMs = Math.round(performance.now() - startedAt);
    self.postMessage({ type: 'done', id, elapsedMs });
  } catch (err) {
    self.postMessage({ type: 'error', id, message: formatPythonError(err) });
  }
};
