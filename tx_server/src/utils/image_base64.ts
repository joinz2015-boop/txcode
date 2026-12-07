import * as fs from 'fs';
import * as path from 'path';

const IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'];

export function getMimeFromPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  const mimeMap: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.bmp': 'image/bmp',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.tiff': 'image/tiff',
    '.tif': 'image/tiff',
  };
  return mimeMap[ext] || 'image/png';
}

export function isImagePath(filePath: string): boolean {
  return IMAGE_EXTENSIONS.includes(path.extname(filePath).toLowerCase());
}

export function buildImageDataUrl(filePath: string, buffer: Buffer): string {
  return `data:${getMimeFromPath(filePath)};base64,${buffer.toString('base64')}`;
}

export async function resolveImageUrl(url: string): Promise<string> {
  if (url.startsWith('http://') || url.startsWith('https://') || url.startsWith('data:')) {
    return url;
  }

  if (!fs.existsSync(url)) {
    throw new Error(`[resolveImageUrl] 图片文件不存在，无法转为 Base64: ${url}`);
  }

  try {
    const buffer = fs.readFileSync(url);
    return buildImageDataUrl(url, buffer);
  } catch (error) {
    throw new Error(
      `[resolveImageUrl] 读取图片文件失败: ${url} (${error instanceof Error ? error.message : String(error)})`
    );
  }
}
