/** Processor time this process used since `start` (`process.cpuUsage()`), so a busy machine does not fail a speed check. */
export function cpuMs(start: NodeJS.CpuUsage): number {
  const { user, system } = process.cpuUsage(start);
  return (user + system) / 1_000;
}
