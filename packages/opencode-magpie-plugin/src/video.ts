import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GatewayConnection } from './gateway.js';
import { collectModels, NAMESPACE, withoutRemoteCopies } from './image.js';
import type { SkillEditor, ToolEditor } from './opencode.js';

const MAX_RETRY_DELAY_MS = 60_000;
const MAX_RETRIES = 8;
const FAILED = new Set(['failed', 'cancelled', 'canceled', 'expired']);
const DONE = new Set(['completed', 'succeeded']);

const headers = (connection: GatewayConnection): Record<string, string> => ({
  Authorization: `Bearer ${connection.token}`,
  'X-Magpie-Agent': connection.agentID ?? 'opencode',
});

/** The video models Magpie generates with. */
export const listVideoModels = async (
  connection: GatewayConnection,
  signal?: AbortSignal,
): Promise<{ id: string; name: string }[]> => {
  await connection.ensure();
  const response = await fetch(`${connection.baseURL}/models?kind=video`, {
    headers: headers(connection),
    redirect: 'error',
    signal: AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]),
  });
  if (!response.ok) throw new Error(`Magpie 视频模型列表失败：HTTP ${response.status}`);
  const body = (await response.json().catch(() => undefined)) as
    | { data?: { id?: unknown; kind?: unknown; display_name?: unknown }[] }
    | undefined;
  return withoutRemoteCopies(
    (body?.data ?? []).flatMap((row) =>
      row.kind === 'video' && typeof row.id === 'string'
        ? [{ id: row.id, name: typeof row.display_name === 'string' ? row.display_name : row.id }]
        : [],
    ),
  );
};

const wait = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });

/** How long Magpie asks to wait before asking again; undefined when it gives no usable hint. */
const retryDelay = (response: Response): number | undefined => {
  const value = response.headers.get('retry-after')?.trim();
  if (!value) return undefined;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  return Number.isNaN(ms) ? undefined : Math.min(Math.max(ms, 0), MAX_RETRY_DELAY_MS);
};

/** A 429 or 503 that says when to come back is waited out; without that hint it is Magpie's refusal. */
const request = async (
  connection: GatewayConnection,
  path: string,
  init: { method?: string; body?: string },
  signal: AbortSignal,
): Promise<Response> => {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`${connection.baseURL}${path}`, {
      ...init,
      headers: {
        ...headers(connection),
        ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      redirect: 'error',
      signal,
    });
    const delay =
      response.status === 429 || response.status === 503 ? retryDelay(response) : undefined;
    if (delay === undefined || attempt >= MAX_RETRIES) return response;
    await response.body?.cancel().catch(() => {});
    await wait(delay, signal);
  }
};

type VideoJob = { id?: string; status?: string; model?: string; error?: { message?: string } };

const readJob = async (response: Response, fallback: string): Promise<VideoJob> => {
  const body = (await response.json().catch(() => undefined)) as VideoJob | undefined;
  if (!response.ok) throw new Error(body?.error?.message ?? `${fallback}：HTTP ${response.status}`);
  return body ?? {};
};

export type VideoInput = {
  prompt: string;
  model?: string;
  seconds?: string | number;
  size?: string;
  image?: string;
  reference_images?: string[];
};

export type VideoTiming = { pollMs?: number; timeoutMs?: number };

/** Generates one video through Magpie's /videos, waits for it, and keeps the mp4 in the temp folder. */
export const drawVideo = async (
  connection: GatewayConnection,
  input: VideoInput,
  signal?: AbortSignal,
  timing: VideoTiming = {},
): Promise<{ path: string; model?: string; id: string }> => {
  await connection.ensure();
  const timeoutMs = timing.timeoutMs ?? 20 * 60_000;
  const deadline = AbortSignal.timeout(timeoutMs);
  const combined = AbortSignal.any([deadline, ...(signal ? [signal] : [])]);
  let id: string | undefined;
  try {
    const { seconds, ...rest } = input;
    let job = await readJob(
      await request(
        connection,
        '/videos',
        {
          method: 'POST',
          // Without a model Magpie generates with the one chosen in its Settings.
          body: JSON.stringify({
            ...rest,
            ...(seconds === undefined ? {} : { seconds: String(seconds) }),
          }),
        },
        combined,
      ),
      'Magpie 视频生成失败',
    );
    id = job.id;
    if (!id) throw new Error('Magpie 没有返回视频任务。');
    const model = job.model;
    for (;;) {
      const status = job.status?.toLowerCase() ?? '';
      if (FAILED.has(status)) {
        throw new Error(job.error?.message ?? `Magpie 视频生成失败：任务${status}`);
      }
      if (DONE.has(status)) break;
      await wait(timing.pollMs ?? 3000, combined);
      job = await readJob(
        await request(connection, `/videos/${encodeURIComponent(id)}`, {}, combined),
        'Magpie 视频任务查询失败',
      );
    }
    const download = await request(
      connection,
      `/videos/${encodeURIComponent(id)}/content`,
      {},
      combined,
    );
    if (!download.ok) {
      const body = (await download.json().catch(() => undefined)) as VideoJob | undefined;
      throw new Error(body?.error?.message ?? `Magpie 视频下载失败：HTTP ${download.status}`);
    }
    const bytes = Buffer.from(await download.arrayBuffer());
    if (!bytes.length) throw new Error('Magpie 没有返回视频。');
    const folder = join(tmpdir(), 'magpie-videos');
    await mkdir(folder, { recursive: true });
    const path = join(folder, `video-${Date.now()}.mp4`);
    await writeFile(path, bytes);
    return { path, model: job.model ?? model ?? input.model, id };
  } catch (error) {
    if (deadline.aborted && !signal?.aborted) {
      throw new Error(
        `Magpie 视频生成超过 ${Math.round(timeoutMs / 60_000)} 分钟仍未完成${id ? `（任务 ${id}）` : ''}。`,
      );
    }
    throw error;
  }
};

/** A link to the saved file; a path with spaces or brackets goes in angle brackets so it still parses. */
export const markdownVideo = (path: string): string =>
  `[video](${/[\s()[\]]/.test(path) ? `<${path}>` : path})`;

export const registerVideoTools = (
  editor: ToolEditor,
  connections: readonly GatewayConnection[],
): void => {
  const defaultConnection = connections[connections.length - 1];
  const list = (signal: AbortSignal) => collectModels(connections, listVideoModels, signal);
  const options = { namespace: NAMESPACE, codemode: true } as const;
  editor.add({
    name: 'video_list',
    description: 'List the video models Magpie can generate with, one provider/model id per line.',
    input: { type: 'object', properties: {}, additionalProperties: false },
    options,
    execute: async (_input, context) => {
      const models = await list(context.signal);
      return {
        content: models.size
          ? Array.from(models, ([id, { name }]) => `${id}  ${name}`).join('\n')
          : 'No video model is available in Magpie.',
      };
    },
  });
  editor.add({
    name: 'video_gen',
    description:
      'Generate one video through Magpie and save it as mp4. Returns the file path and a Markdown link. Load skill magpie-video-generate first.',
    input: {
      type: 'object',
      properties: {
        prompt: { type: 'string', minLength: 1 },
        model: {
          type: 'string',
          description: 'provider/model from video_list; omit for Magpie’s default.',
        },
        seconds: {
          type: ['string', 'integer'],
          description: 'Length in seconds, such as 4, 8 or 12.',
        },
        size: { type: 'string', description: 'WIDTHxHEIGHT such as 1280x720, or 16:9 / 9:16.' },
        image: {
          type: 'string',
          description: 'First-frame image: an http(s) URL or a base64 data URI.',
        },
        reference_images: {
          type: 'array',
          items: { type: 'string' },
          description: 'Reference images: http(s) URLs or base64 data URIs.',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    options,
    execute: async (input, context) => {
      const video = input as VideoInput;
      let connection = defaultConnection;
      if (video.model && connections.length > 1) {
        const match = (await list(context.signal)).get(video.model);
        if (!match) throw new Error(`Magpie 视频模型不可用：${video.model}`);
        connection = match.connection;
      }
      const { path, model } = await drawVideo(connection, video, context.signal);
      return { content: `${path}\n${markdownVideo(path)}${model ? `\n(${model})` : ''}` };
    },
  });
};

export const VIDEO_SKILL_ID = 'magpie-video-generate';

const SKILL = [
  '# Magpie video generation',
  '',
  'Tools: `tools.magpie.video_list`, `tools.magpie.video_gen` (code mode).',
  '',
  '1. Pick the model. Use the one the user named; otherwise omit `model` and Magpie generates with its default. To see what exists, call `video_list` and copy an id from it.',
  '   Done when you hold a model id or have chosen the default.',
  '2. Write the prompt: subject, action, camera movement, style, and any sound or dialogue. Optional `seconds` (such as `4`, `8`, `12`), `size` (`1280x720`, `720x1280`, `16:9`, `9:16`), `image` for the first frame and `reference_images` to guide the look; each image is an http(s) URL or a base64 data URI.',
  '   Some models take only fixed lengths or sizes: after a parameter error, retry with what the error lists.',
  '   Done when the prompt is non-empty.',
  '3. Call `video_gen` once. It submits the job, waits for it (often minutes; busy replies with Retry-After are waited out), downloads the mp4 and returns its path and a Markdown link `[video](<path>)`.',
  '   If it fails because that model is unavailable (quota, credits, a reset time, not served, unsupported length or size), do not retry it: call `video_list`, pick another model, preferably from another provider, and call `video_gen` again. Try at most three models.',
  '   Done when you have a saved file path, or every tried model has failed.',
  '4. Give the user the file path and the Markdown link as they are, and name the model that made it. Copy the file into the project with the shell when the user wants it there. If every model failed, tell the user each failure as written, including any reset time.',
  '',
  'Each video spends the user’s credits: after a success, generate again only if the user asks.',
].join('\n');

export const registerVideoSkill = (editor: SkillEditor, path: string): void => {
  editor.add({
    id: VIDEO_SKILL_ID,
    name: VIDEO_SKILL_ID,
    description: 'Magpie video generation: load before generating any video, clip or animation.',
    path,
    content: SKILL,
  });
};
