export const CREATE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
export const CREATE_IMAGE_MAX_COUNT = 8;
export const CREATE_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const CREATE_IMAGE_MAX_TOTAL_BYTES = 25 * 1024 * 1024;

export function imageFileDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('bad_image_data'));
    reader.onerror = () => reject(reader.error ?? new Error('image_read_failed'));
    reader.readAsDataURL(file);
  });
}
