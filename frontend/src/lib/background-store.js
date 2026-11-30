export const MAX_BACKGROUND_BYTES = 10 * 1024 * 1024;
const DATABASE = 'wavely.background';
const STORE = 'images';
const KEY = 'custom';
const EVENT = 'wavely:background-change';

function openDatabase() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('Хранилище фона недоступно в этом окружении.'));
      return;
    }
    let blocked = false;
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onerror = () => reject(new Error('Не удалось открыть хранилище фона.'));
    request.onblocked = () => {
      blocked = true;
      reject(new Error('Закройте другие окна приложения и повторите попытку.'));
    };
    request.onsuccess = () => {
      if (blocked) request.result.close();
      else resolve(request.result);
    };
  });
}

async function transact(mode, operation) {
  const db = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE, mode);
      const request = operation(transaction.objectStore(STORE));
      transaction.oncomplete = () => resolve(request.result ?? null);
      transaction.onerror = transaction.onabort = () => reject(new Error('Не удалось сохранить или загрузить фон. Проверьте свободное место и доступ к хранилищу.'));
    });
  } finally {
    db.close();
  }
}

export function readBackground() {
  return transact('readonly', (store) => store.get(KEY));
}

function notify() {
  window.dispatchEvent(new Event(EVENT));
}

export function subscribeBackground(listener) {
  window.addEventListener(EVENT, listener);
  return () => window.removeEventListener(EVENT, listener);
}

export async function validateBackground(file) {
  if (!file || file.size === 0) throw new Error('Выберите непустое изображение PNG, JPEG или GIF.');
  if (file.size > MAX_BACKGROUND_BYTES) throw new Error('Размер изображения не должен превышать 10 МБ.');
  const bytes = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const startsWith = (signature) => signature.every((byte, index) => bytes[index] === byte);
  const type = startsWith([137, 80, 78, 71, 13, 10, 26, 10]) ? 'image/png'
    : startsWith([255, 216, 255]) ? 'image/jpeg'
      : startsWith([71, 73, 70, 56, 55, 97]) || startsWith([71, 73, 70, 56, 57, 97]) ? 'image/gif' : null;
  if (!type) throw new Error('Формат файла не поддерживается. Выберите PNG, JPEG или GIF.');
  // Trust the signature, not the extension or the MIME supplied by the file picker.
  const blob = new Blob([file], { type });
  const url = URL.createObjectURL(blob);
  try {
    await new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => image.naturalWidth && image.naturalHeight ? resolve() : reject(new Error('Изображение повреждено.'));
      image.onerror = () => reject(new Error('Не удалось прочитать изображение. Возможно, файл повреждён.'));
      image.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
  return blob;
}

export async function saveBackground(file, onProgress = () => {}) {
  onProgress('Проверка изображения…');
  const blob = await validateBackground(file);
  onProgress('Сохранение изображения…');
  await transact('readwrite', (store) => store.put(blob, KEY));
  notify();
  return blob;
}

export async function clearBackground() {
  await transact('readwrite', (store) => store.delete(KEY));
  notify();
}
