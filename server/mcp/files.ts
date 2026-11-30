// Short-lived binary transfers let a client handle PDFs and ZIPs larger than one MCP message.
import { createWriteStream, openAsBlob } from 'node:fs';
import { mkdir, open, readdir, rm, stat, utimes } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';

export const chunkSize = 192 * 1024;
const inlineData = z.base64().max(4 * 1024 * 1024);
export const fileInput = z.object({
  name: z.string().min(1).max(180),
  mimeType: z.string().max(160),
  content: z
    .union([
      z.object({ base64: inlineData }),
      z.object({ fileId: z.uuid(), size: z.number().int().nonnegative() }),
    ])
    .describe('Use base64 for small files, or a completed upload_file_chunk transfer.'),
});
export type InputFile = z.infer<typeof fileInput>;

export class TransferFiles {
  private busy = new Set<string>();
  private nextCleanup = 0;
  constructor(private root: string) {}
  private location(grant: string, id: string) {
    return path.join(this.root, z.uuid().parse(grant) + '.' + z.uuid().parse(id));
  }
  async prepare() {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    if (this.nextCleanup > Date.now()) return;
    this.nextCleanup = Date.now() + 3600_000;
    for (const item of await readdir(this.root, { withFileTypes: true })) {
      if (!item.isFile()) continue;
      const file = path.join(this.root, item.name);
      const info = await stat(file).catch(() => undefined);
      if (info && info.mtimeMs < Date.now() - 86400_000 && !this.busy.has(file))
        await rm(file, { force: true });
    }
  }
  async upload(grant: string, id: string | undefined, offset: number, base64: string) {
    if (!id && offset !== 0) throw new Error('Начните передачу со смещения 0.');
    const fileId = id ?? randomUUID();
    const file = this.location(grant, fileId);
    await this.prepare();
    if (this.busy.has(file)) throw new Error('Дождитесь предыдущей части файла.');
    this.busy.add(file);
    try {
      const handle = await open(file, id ? 'r+' : 'wx+', 0o600);
      try {
        const bytes = Buffer.from(base64, 'base64');
        const { size } = await handle.stat();
        if (size !== offset) {
          if (offset + bytes.length === size) {
            const previous = Buffer.alloc(bytes.length);
            const read = await handle.read(previous, 0, bytes.length, offset);
            if (read.bytesRead === bytes.length && previous.equals(bytes)) return { fileId, size };
          }
          throw new Error('Следующее смещение: ' + size);
        }
        let written = 0;
        try {
          while (written < bytes.length) {
            const part = await handle.write(bytes, written, bytes.length - written, offset + written);
            written += part.bytesWritten;
          }
        } catch (error) {
          await handle.truncate(offset);
          throw error;
        }
        return { fileId, size: offset + bytes.length };
      } finally {
        await handle.close();
      }
    } finally {
      this.busy.delete(file);
    }
  }
  async blob(grant: string, input: InputFile) {
    if ('base64' in input.content)
      return new Blob([Buffer.from(input.content.base64, 'base64')], { type: input.mimeType });
    const file = this.location(grant, input.content.fileId);
    const info = await stat(file);
    if (info.size !== input.content.size) throw new Error('Размер загруженного файла изменился.');
    await utimes(file, new Date(), new Date());
    return openAsBlob(file, { type: input.mimeType });
  }
  async download(grant: string, response: globalThis.Response) {
    if (!response.body) throw new Error('Пустой файл.');
    await this.prepare();
    const fileId = randomUUID();
    const file = this.location(grant, fileId);
    try {
      await pipeline(
        Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),
        createWriteStream(file, { flags: 'wx', mode: 0o600 }),
      );
      const disposition = response.headers.get('content-disposition') ?? '';
      const encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
      const name = encoded ? decodeURIComponent(encoded) : /filename="([^"]+)"/i.exec(disposition)?.[1];
      return {
        fileId,
        size: (await stat(file)).size,
        name,
        mimeType: response.headers.get('content-type'),
        readWith: 'read_file_chunk',
      };
    } catch (error) {
      await rm(file, { force: true });
      throw error;
    }
  }
  async read(grant: string, id: string, offset: number, length: number) {
    const file = this.location(grant, id);
    const handle = await open(file, 'r');
    try {
      const { size } = await handle.stat();
      if (offset > size) throw new Error('Смещение за пределами файла.');
      const data = Buffer.alloc(Math.min(size - offset, length));
      const { bytesRead } = await handle.read(data, 0, data.length, offset);
      await handle.utimes(new Date(), new Date());
      return {
        base64: data.subarray(0, bytesRead).toString('base64'),
        nextOffset: offset + bytesRead,
        eof: offset + bytesRead === size,
        size,
      };
    } finally {
      await handle.close();
    }
  }
}
