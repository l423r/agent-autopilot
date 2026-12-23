import { createHash } from 'node:crypto';

// Both predecessors ship this exact queue. Only the fallback copy gets
// these two guards. Its own assignNext calls pickWorker under the lock.
export function rollbackQueue(bytes) {
  if (createHash('sha256').update(bytes).digest('hex') !==
      'c9f3b31663d87e30b11e96816fdd589b70d33c9461c8b77f1f6f3485a3a94b42') throw Error('base-changed');
  return bytes.toString()
    .replace("  if (!Number.isSafeInteger(version)) throw new Error('Command version required');",
      "  if (type === 'answer') throw Error('Для ответа обновите пульт и диспетчер');\n$&")
    .replace("    if (d.action !== 'run') {", [
      "    if (d.action === 'run' && s.decisions?.some(row => row.planId === planId && row.taskId === d.task.id)) {",
      "      skip('blocked');",
      '      continue;',
      '    }',
      '$&',
    ].join('\n'));
}
