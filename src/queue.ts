const chains = new Map<string, Promise<unknown>>();

/**
 * รับงานเรียงลำดับต่อ channel เพื่อไม่ให้ข้อความถูกประมวลผลพร้อมกัน
 * (กันประวัติการสนทนาสลับไปมา / หลุดคิว)
 */
export function runExclusive<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = chains.get(key) ?? Promise.resolve();
  const current = previous.then(task, task);
  const settled = current.then(
    () => undefined,
    () => undefined,
  );
  chains.set(key, settled);
  // ลบ key ออกจาก Map เมื่อคิวนี้เป็นงานล่าสุดและทำงานเสร็จแล้ว เพื่อไม่ให้กิน RAM สะสม
  void settled.then(() => {
    if (chains.get(key) === settled) {
      chains.delete(key);
    }
  });
  return current;
}
