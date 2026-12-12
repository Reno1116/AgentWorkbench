const MiB = 1024 * 1024;
const maxMiB = 50;
export const maxFiles = 200;
export const diffBuffer = 64 * MiB;
export const previewLimit = 512 * 1024;

export function patchLimitReason(files, patch) {
  if (files.length > maxFiles) return `共 ${files.length} 个文件，超过 ${maxFiles} 个文件的上限`;
  if (!patch) return `差异输出超出 ${diffBuffer / MiB} MiB 缓冲区，无法测量完整补丁`;
  if (patch.length > maxMiB * MiB) {
    return `补丁 ${(patch.length / MiB).toFixed(2)} MiB（${patch.length} 字节），超过 ${maxMiB} MiB 上限`;
  }
}
