import { Platform } from 'react-native';

export interface PreparedBcaImage {
  dataUrl: string;
  mimeType: 'image/jpeg';
  width: number;
  height: number;
  byteSize: number;
}

const MAX_EDGE_PX = 1600;
const JPEG_QUALITY = 0.86;
const MAX_UPLOAD_BYTES = 2_400_000;

/**
 * Downscales and gently contrast-boosts a gym BCA photo on-device (HTML5 Canvas on web)
 * so crooked/dim thermal receipts become crisp for Vision extraction while keeping upload tiny.
 * The raw photo is never persisted after extraction.
 */
export async function prepareBcaImageFile(file: File): Promise<PreparedBcaImage> {
  if (Platform.OS !== 'web' || typeof document === 'undefined') {
    throw new Error('Photo file scanning is available in the web app. Use manual entry on this device.');
  }
  if (!file.type.startsWith('image/')) {
    throw new Error('Please choose a photo (JPG, PNG, or WebP) of your BCA report.');
  }
  if (file.size > 20 * 1024 * 1024) {
    throw new Error('Image is too large (max 20 MB).');
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new window.Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('Could not read that image. Try a JPG or PNG photo.'));
      img.src = objectUrl;
    });

    const naturalW = image.naturalWidth || image.width;
    const naturalH = image.naturalHeight || image.height;
    if (!naturalW || !naturalH) {
      throw new Error('Could not read image dimensions.');
    }

    const scale = Math.min(1, MAX_EDGE_PX / Math.max(naturalW, naturalH));
    const width = Math.max(1, Math.round(naturalW * scale));
    const height = Math.max(1, Math.round(naturalH * scale));

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Canvas image preparation is unavailable in this browser.');
    }

    // Fill pure white behind transparent PNGs and apply gentle receipt contrast boost
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    if ('filter' in ctx) {
      ctx.filter = 'contrast(1.12) brightness(1.03)';
    }
    ctx.drawImage(image, 0, 0, width, height);

    let quality = JPEG_QUALITY;
    let dataUrl = canvas.toDataURL('image/jpeg', quality);
    let byteSize = Math.ceil((dataUrl.length * 3) / 4);

    while (byteSize > MAX_UPLOAD_BYTES && quality > 0.52) {
      quality -= 0.1;
      dataUrl = canvas.toDataURL('image/jpeg', quality);
      byteSize = Math.ceil((dataUrl.length * 3) / 4);
    }

    if (byteSize > MAX_UPLOAD_BYTES) {
      throw new Error('Processed photo is still too large. Try cropping closer to the report.');
    }

    return {
      dataUrl,
      mimeType: 'image/jpeg',
      width,
      height,
      byteSize,
    };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export function pickWebImageFile(): Promise<File | null> {
  if (Platform.OS !== 'web' || typeof document === 'undefined') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.style.display = 'none';
    let settled = false;
    const finish = (file: File | null) => {
      if (settled) return;
      settled = true;
      window.removeEventListener('focus', onFocus);
      input.remove();
      resolve(file);
    };
    const onFocus = () => {
      // Allow change event to fire before resolving null on cancel
      window.setTimeout(() => {
        if (!settled) finish(input.files?.[0] ?? null);
      }, 350);
    };
    input.onchange = () => finish(input.files?.[0] ?? null);
    window.addEventListener('focus', onFocus, { once: true });
    document.body.appendChild(input);
    input.click();
  });
}
