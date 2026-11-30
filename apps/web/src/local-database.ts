export function storageError(error: DOMException | null, fallback: string): Error {
  if (error?.name === 'QuotaExceededError') return new Error('本机存储空间不足，请释放空间后重试。', { cause: error });
  if (error?.name === 'VersionError') return new Error('本机数据由较新版本写入，请更新聆记后重试。', { cause: error });
  return error ?? new Error(fallback);
}

export function databaseOpener(open: () => IDBOpenDBRequest) {
  let pending: Promise<IDBDatabase> | undefined;
  return () => pending ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = open();
    let blocked = false;
    request.onblocked = () => {
      blocked = true;
      reject(new Error('本机数据升级被其他页面占用，请关闭其他聆记页面后重试。'));
    };
    request.onerror = () => reject(storageError(request.error, '无法打开本机数据'));
    request.onsuccess = () => {
      const db = request.result;
      if (blocked) { db.close(); return; }
      db.onversionchange = () => { db.close(); pending = undefined; };
      resolve(db);
    };
  }).catch(error => { pending = undefined; throw error; });
}
