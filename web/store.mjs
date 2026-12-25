// Files of the website: an S3 bucket (BUCKET), or a folder on this computer (DATA_DIR) for development and tests.
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';

export function createStore({ bucket = process.env.BUCKET, dir = process.env.DATA_DIR } = {}) {
  const store = bucket ? s3Store(bucket) : dir ? folderStore(dir) : null;
  if (!store) throw new Error('Set BUCKET or DATA_DIR.');
  return {
    ...store,
    async getJson(key) { const b = await store.get(key); return b && JSON.parse(b.toString()); },
    putJson: (key, value) => store.put(key, Buffer.from(JSON.stringify(value))),
  };
}

function s3Store(Bucket) {
  const ready = import('@aws-sdk/client-s3').then(s3 => ({ s3, client: new s3.S3Client({}) }));
  return {
    async get(Key) {
      const { s3, client } = await ready;
      try { return Buffer.from(await (await client.send(new s3.GetObjectCommand({ Bucket, Key }))).Body.transformToByteArray()); } catch (e) {
        if (e.name === 'NoSuchKey') return null;
        throw e;
      }
    },
    async put(Key, Body) { const { s3, client } = await ready; await client.send(new s3.PutObjectCommand({ Bucket, Key, Body, ServerSideEncryption: 'AES256' })); },
    async keys(Prefix) {
      const { s3, client } = await ready;
      const out = [];
      for await (const page of s3.paginateListObjectsV2({ client }, { Bucket, Prefix })) out.push(...(page.Contents ?? []).map(o => o.Key));
      return out;
    },
    async remove(keys) {
      const { s3, client } = await ready;
      for (let i = 0; i < keys.length; i += 1000) {
        const r = await client.send(new s3.DeleteObjectsCommand({ Bucket, Delete: { Quiet: true, Objects: keys.slice(i, i + 1000).map(Key => ({ Key })) } }));
        if (r.Errors?.length) throw new Error(`${r.Errors.length} files were not deleted: ${r.Errors[0].Code}`);
      }
    },
  };
}

function folderStore(dir) {
  const missing = e => { if (e.code === 'ENOENT') return null; throw e; };
  return {
    get: key => readFile(join(dir, key)).catch(missing),
    async put(key, data) { await mkdir(dirname(join(dir, key)), { recursive: true }); await writeFile(join(dir, key), data); },
    async keys(prefix) {
      const start = join(dir, prefix.slice(0, prefix.lastIndexOf('/') + 1));
      const files = await readdir(start, { recursive: true, withFileTypes: true }).catch(missing) ?? [];
      return files.filter(f => f.isFile()).map(f => relative(dir, join(f.parentPath, f.name))).filter(k => k.startsWith(prefix)).sort();
    },
    async remove(keys) { await Promise.all(keys.map(k => rm(join(dir, k), { force: true }))); },
  };
}
