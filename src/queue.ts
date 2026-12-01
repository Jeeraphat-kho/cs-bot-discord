const chains = new Map<string, Promise<unknown>>();

/**
 * รับงานเรียงลำดับต่อ channel เพื่อไม่ให้ข้อความถูกประมวลผลพร้อมกัน
 * (กันประวัติการสนทนาสลับไปมา / หลุดคิว)
 */
export function runExclusive<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = chains.get(key) ?? Promise.resolve();
  const current = previous.then(task, task);
  chains.set(
    key,
    current.then(
      () => undefined,
      () => undefined,
    ),
  );
  return current;
}
