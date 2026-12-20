import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GatewayConnection } from '../src/gateway.js';
import type { SkillEditor, ToolEditor } from '../src/opencode.js';
import { registerMagpieSkills, registerMagpieTools } from '../src/tools.js';
import {
  drawVideo,
  listVideoModels,
  markdownVideo,
  registerVideoSkill,
  registerVideoTools,
  VIDEO_SKILL_ID,
} from '../src/video.js';

const servers: ReturnType<typeof createServer>[] = [];
const MP4 = Buffer.from('000000186674797069736f6d', 'hex');
const fast = { pollMs: 1 };

const gateway = async (handler: Parameters<typeof createServer>[0]): Promise<GatewayConnection> => {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    token: 'secret',
    remote: false,
    ensure: async () => {},
  };
};

const json = (response: Parameters<Parameters<typeof createServer>[0]>[1], body: unknown) => {
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify(body));
};

const readBody = (request: Parameters<Parameters<typeof createServer>[0]>[0]): Promise<string> =>
  new Promise((resolve) => {
    let text = '';
    request.on('data', (chunk) => {
      text += chunk;
    });
    request.on('end', () => resolve(text));
  });

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
});

describe('magpie video', () => {
  it('lists only the video rows and drops a remote copy of a local model', async () => {
    let url: string | undefined;
    let auth: string | undefined;
    let agent: string | string[] | undefined;
    const connection = await gateway((request, response) => {
      url = request.url;
      auth = request.headers.authorization;
      agent = request.headers['x-magpie-agent'];
      json(response, {
        data: [
          { id: 'codex/gpt-5.5' },
          { id: 'codex/gpt-image-2', kind: 'image' },
          { id: 'xai/video', kind: 'video', display_name: 'Grok Video' },
          { id: 'remote-magpie/xai/video', kind: 'video' },
          { id: 'remote-magpie/veo/3', kind: 'video' },
        ],
      });
    });
    connection.agentID = 'yuri';
    expect(await listVideoModels(connection)).toEqual([
      { id: 'xai/video', name: 'Grok Video' },
      { id: 'remote-magpie/veo/3', name: 'remote-magpie/veo/3' },
    ]);
    expect(url).toBe('/v1/models?kind=video');
    expect(auth).toBe('Bearer secret');
    expect(agent).toBe('yuri');
  });

  it('creates a job, polls it to completion, downloads the mp4 and returns its path', async () => {
    let created: Record<string, unknown> | undefined;
    let polls = 0;
    const connection = await gateway(async (request, response) => {
      expect(request.headers.authorization).toBe('Bearer secret');
      if (request.method === 'POST' && request.url === '/v1/videos') {
        created = JSON.parse(await readBody(request));
        json(response, { id: 'video_1', status: 'queued', model: 'xai/video' });
      } else if (request.url === '/v1/videos/video_1') {
        polls += 1;
        json(response, { id: 'video_1', status: polls < 2 ? 'in_progress' : 'completed' });
      } else if (request.url === '/v1/videos/video_1/content') {
        response.setHeader('Content-Type', 'video/mp4');
        response.end(MP4);
      } else {
        response.statusCode = 404;
        response.end();
      }
    });
    const result = await drawVideo(
      connection,
      {
        prompt: 'a magpie flying',
        model: 'xai/video',
        seconds: 8,
        size: '1280x720',
        image: 'https://example.com/a.png',
        reference_images: ['https://example.com/b.png'],
      },
      undefined,
      fast,
    );
    expect(created).toEqual({
      prompt: 'a magpie flying',
      model: 'xai/video',
      seconds: '8',
      size: '1280x720',
      image: 'https://example.com/a.png',
      reference_images: ['https://example.com/b.png'],
    });
    expect(polls).toBe(2);
    expect(result).toMatchObject({ id: 'video_1', model: 'xai/video' });
    expect(result.path).toMatch(/magpie-videos\/video-\d+\.mp4$/);
    expect(await readFile(result.path)).toEqual(MP4);
  });

  it('leaves the model out when none is named, so Magpie uses its own default', async () => {
    let created: Record<string, unknown> | undefined;
    const connection = await gateway(async (request, response) => {
      if (request.method === 'POST') {
        created = JSON.parse(await readBody(request));
        json(response, { id: 'v', status: 'completed' });
      } else response.end(MP4);
    });
    await drawVideo(connection, { prompt: 'a magpie' }, undefined, fast);
    expect(created).toEqual({ prompt: 'a magpie' });
  });

  it.each([
    429, 503,
  ])('waits out a %s that carries Retry-After, on create and on poll', async (status) => {
    const seen: string[] = [];
    let busy = { create: true, poll: true };
    const connection = await gateway((request, response) => {
      seen.push(`${request.method} ${request.url}`);
      if (request.method === 'POST' && busy.create) {
        busy = { ...busy, create: false };
        response.statusCode = status;
        response.setHeader('Retry-After', '0');
        json(response, { error: { message: 'busy' } });
      } else if (request.method === 'POST') json(response, { id: 'v', status: 'queued' });
      else if (request.url === '/v1/videos/v' && busy.poll) {
        busy = { ...busy, poll: false };
        response.statusCode = status;
        response.setHeader('Retry-After', '0');
        json(response, { error: { message: 'busy' } });
      } else if (request.url === '/v1/videos/v') json(response, { id: 'v', status: 'completed' });
      else response.end(MP4);
    });
    await drawVideo(connection, { prompt: 'a magpie' }, undefined, fast);
    expect(seen).toEqual([
      'POST /v1/videos',
      'POST /v1/videos',
      'GET /v1/videos/v',
      'GET /v1/videos/v',
      'GET /v1/videos/v/content',
    ]);
  });

  it("passes Magpie's refusal on as written when it names no time to retry", async () => {
    let calls = 0;
    const connection = await gateway((_request, response) => {
      calls += 1;
      response.statusCode = 429;
      json(response, { error: { message: 'usage limit reached until Nov 4' } });
    });
    await expect(drawVideo(connection, { prompt: 'a magpie' }, undefined, fast)).rejects.toThrow(
      'usage limit reached until Nov 4',
    );
    expect(calls).toBe(1);
  });

  it('reports a failed job with its own message', async () => {
    const connection = await gateway(async (request, response) => {
      if (request.method === 'POST') json(response, { id: 'v', status: 'queued' });
      else json(response, { id: 'v', status: 'failed', error: { message: 'content blocked' } });
    });
    await expect(drawVideo(connection, { prompt: 'a magpie' }, undefined, fast)).rejects.toThrow(
      'content blocked',
    );
  });

  it('gives up with the job id when the video takes longer than the deadline', async () => {
    const connection = await gateway((request, response) => {
      json(response, {
        id: 'slow_1',
        status: request.method === 'POST' ? 'queued' : 'in_progress',
      });
    });
    await expect(
      drawVideo(connection, { prompt: 'a magpie' }, undefined, { pollMs: 5, timeoutMs: 60 }),
    ).rejects.toThrow('slow_1');
  });

  it('returns the saved file as a path and a Markdown link, bracketing a path that would not parse', () => {
    expect(markdownVideo('/tmp/magpie-videos/video-1.mp4')).toBe(
      '[video](/tmp/magpie-videos/video-1.mp4)',
    );
    expect(markdownVideo('/tmp/my videos/a (1).mp4')).toBe('[video](</tmp/my videos/a (1).mp4>)');
  });

  it('registers two code-mode tools in the magpie namespace and a short skill', () => {
    const tools: Parameters<ToolEditor['add']>[0][] = [];
    registerVideoTools({ namespace: () => {}, add: (tool) => tools.push(tool) }, [
      { baseURL: '', token: '', remote: false, ensure: async () => {} },
    ]);
    expect(tools.map((tool) => tool.name)).toEqual(['video_list', 'video_gen']);
    expect(
      tools.every((tool) => tool.options?.codemode && tool.options.namespace === 'magpie'),
    ).toBe(true);

    const skills: Parameters<SkillEditor['add']>[0][] = [];
    registerVideoSkill({ add: (skill) => skills.push(skill) }, '/plugin');
    expect(skills[0]?.id).toBe(VIDEO_SKILL_ID);
    expect(skills[0]?.description.length).toBeLessThan(120);
    expect(skills[0]?.content).toContain('video_gen');
  });

  it('registers the namespace once for image and video together', () => {
    const namespaces: string[] = [];
    const tools: string[] = [];
    registerMagpieTools(
      { namespace: (entry) => namespaces.push(entry.name), add: (tool) => tools.push(tool.name) },
      [{ baseURL: '', token: '', remote: false, ensure: async () => {} }],
    );
    expect(namespaces).toEqual(['magpie']);
    expect(tools).toEqual(['image_list', 'image_gen', 'video_list', 'video_gen']);

    const skills: string[] = [];
    registerMagpieSkills({ add: (skill) => skills.push(skill.id) }, '/plugin');
    expect(skills).toEqual(['magpie-image-generate', 'magpie-video-generate']);
  });

  it('merges video models and generates through the gateway that supplies each model', async () => {
    const jobs: string[] = [];
    const serve = (name: string, ids: string[]) =>
      gateway((request, response) => {
        if (request.url?.startsWith('/v1/models')) {
          json(response, {
            data: ids.map((id) => ({ id, kind: 'video', display_name: name })),
          });
        } else if (request.method === 'POST') {
          jobs.push(name);
          json(response, { id: 'v', status: 'completed' });
        } else response.end(MP4);
      });
    const first = await serve('Local', ['xai/local', 'xai/shared']);
    const last = await serve('Remote', ['xai/shared']);
    const tools: Parameters<ToolEditor['add']>[0][] = [];
    registerVideoTools({ namespace: () => {}, add: (tool) => tools.push(tool) }, [first, last]);
    const context = { signal: new AbortController().signal };
    expect((await tools[0].execute({}, context)).content).toBe(
      'xai/local  Local\nxai/shared  Remote',
    );
    await tools[1].execute({ prompt: 'a magpie', model: 'xai/local' }, context);
    await tools[1].execute({ prompt: 'a magpie', model: 'xai/shared' }, context);
    await tools[1].execute({ prompt: 'a magpie' }, context);
    expect(jobs).toEqual(['Local', 'Remote', 'Remote']);
    await expect(tools[1].execute({ prompt: 'x', model: 'nope/none' }, context)).rejects.toThrow(
      'nope/none',
    );
  });
});
