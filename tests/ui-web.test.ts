import { describe, it } from 'fino:test/test';
import { memoryStore } from 'fino:store';
import { App, cookies, sessions } from 'fino:net/http/app';
import { parseEventStream } from 'fino:net/http/eventstream';
import { h, Signal } from 'fino:ui';
import { page, view, webUI } from 'fino:ui/web';
import { loadViewState } from 'fino:ui/web/state';
async function collectEvents(response: Response) {
  const events: Array<{
    type: string;
    data: unknown;
    id: string | null;
  }> = [];
  for await (const event of parseEventStream(response.body!)) {
    events.push({
      type: event.type,
      data: JSON.parse(event.data),
      id: event.id,
    });
  }
  return events;
}
function makeApp() {
  const store = memoryStore();
  const todos = view({
    id: 'todos',
    state: () => ({
      items: new Signal<string[]>([]),
      draft: new Signal(''),
    }),
    embed: ['draft'],
    actions: {
      add: {
        async handler({ state, checkpoint }, input) {
          state.items.set((items) => items.concat(String(input.text ?? '')));
          await checkpoint();
          state.draft.set('');
        },
      },
    },
    render({ state, actions }) {
      return h(
        'section',
        { id: 'todos' },
        h(
          'ul',
          { id: 'items' },
          state.items.get().map((item) => h('li', null, item)),
        ),
        h(
          'form',
          { action: actions.add },
          h('input', {
            name: 'text',
            value: state.draft.get(),
          }),
          h('button', null, 'Add'),
        ),
      );
    },
  });
  const app = new App();
  const ui = app
    .value('cookies', cookies())
    .value(
      'session',
      sessions({
        store: memoryStore({ namespace: 'sessions' }),
        keys: [
          {
            id: 'test',
            secret: 'ui-session-test-secret',
          },
        ],
        ttlMs: 6e4,
      }),
    )
    .layer(
      webUI({
        store,
        secret: 'test-secret',
      }),
    );
  ui.get('/').handle(page((ctx) => h('main', null, todos.mount(ctx))));
  ui.post('/').handle(page((ctx) => h('main', null, todos.mount(ctx))));
  return {
    app,
    store,
  };
}
function makeSecureApp() {
  const store = memoryStore();
  let handlerRuns = 0;
  const secure = view({
    id: 'secure-view',
    state: () => ({
      items: new Signal<string[]>([]),
      token: new Signal('sealed-value'),
    }),
    embed: [
      {
        key: 'token',
        sealed: true,
      },
    ],
    actions: {
      add: {
        async handler({ state }) {
          handlerRuns++;
          state.items.set((items) => items.concat(String(state.token.get())));
        },
      },
    },
    render({ state, actions }) {
      return h(
        'section',
        { id: 'secure' },
        h(
          'ul',
          null,
          state.items.get().map((item) => h('li', null, item)),
        ),
        h('form', { action: actions.add }, h('button', null, 'Add')),
      );
    },
  });
  const app = new App();
  const ui = app
    .value('cookies', cookies())
    .value(
      'session',
      sessions({
        store: memoryStore({ namespace: 'sessions' }),
        keys: [
          {
            id: 'test',
            secret: 'ui-session-test-secret',
          },
        ],
        ttlMs: 6e4,
      }),
    )
    .layer(
      webUI({
        store,
        secret: 'test-secret',
      }),
    );
  ui.get('/secure').handle(page((ctx) => h('main', null, secure.mount(ctx))));
  ui.post('/secure').handle(page((ctx) => h('main', null, secure.mount(ctx))));
  return {
    app,
    runs: () => handlerRuns,
  };
}
function hidden(html: string, name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = html.match(new RegExp(`name="${escaped}" value="([^"]*)"`));
  if (!match) throw new Error(`missing hidden input ${name}`);
  return match[1]!;
}
function cookieHeader(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
}
describe('fino:ui/web', () => {
  it('renders a page and applies an enhanced action as JSON UI events', async (t) => {
    const { app, store } = makeApp();
    const first = (await app.handle(new Request('http://local/'))) as Response;
    const html = await first.text();
    const cookie = cookieHeader(first);
    t.ok(html.includes('<section id="todos"'), 'view renders into the page');
    t.ok(html.includes('data-fi-action'), 'form is annotated for enhancement');
    t.ok(html.includes('name="_csrf"'), 'form carries its CSRF field');
    t.equal(
      html.includes('test-secret'),
      false,
      'the sealing secret is never rendered into a form',
    );
    const body = new URLSearchParams({
      _view: hidden(html, '_view'),
      _ver: hidden(html, '_ver'),
      _nonce: hidden(html, '_nonce'),
      _csrf: hidden(html, '_csrf'),
      $draft: '',
      text: 'Write tests',
    });
    const action = (await app.handle(
      new Request('http://local/?_action=todos.add', {
        method: 'POST',
        headers: {
          accept: 'text/event-stream',
          cookie,
          'content-type': 'application/x-www-form-urlencoded',
          origin: 'http://local',
          'sec-fetch-site': 'same-origin',
        },
        body: body.toString(),
      }),
    )) as Response;
    t.equal(action.headers.get('content-type')?.split(';')[0], 'text/event-stream');
    const events = await collectEvents(action);
    t.ok(
      events.some(
        (event) =>
          event.type === 'ui' &&
          (event.data as { kind?: string }).kind === 'render' &&
          JSON.stringify(event.data).includes('Write tests'),
      ),
      'action returns an updated semantic render',
    );
    t.equal(events.at(-1)?.type, 'ui');
    t.equal((events.at(-1)?.data as { kind?: string }).kind, 'close');
    t.equal(
      (await loadViewState(store, hidden(html, '_view')))?.version,
      2,
      'checkpoint and final state are both durable',
    );
  });
  it('uses PRG for no-JS actions and rejects invalid CSRF tokens', async (t) => {
    const { app } = makeApp();
    const first = (await app.handle(new Request('http://local/'))) as Response;
    const html = await first.text();
    const cookie = cookieHeader(first);
    const base = {
      _view: hidden(html, '_view'),
      _ver: hidden(html, '_ver'),
      _nonce: hidden(html, '_nonce'),
      _csrf: hidden(html, '_csrf'),
      $draft: '',
      text: 'Plain form',
    };
    const redirect = (await app.handle(
      new Request('http://local/?_action=todos.add', {
        method: 'POST',
        headers: {
          cookie,
          'content-type': 'application/x-www-form-urlencoded',
          origin: 'http://local',
          'sec-fetch-site': 'same-origin',
        },
        body: new URLSearchParams(base).toString(),
      }),
    )) as Response;
    t.equal(redirect.status, 303, 'plain form action redirects');
    t.equal(redirect.headers.get('location'), '/', 'redirects to page URL');
    const rejected = (await app.handle(
      new Request('http://local/?_action=todos.add', {
        method: 'POST',
        headers: {
          cookie,
          accept: 'text/event-stream',
          'content-type': 'application/x-www-form-urlencoded',
          origin: 'http://local',
          'sec-fetch-site': 'same-origin',
        },
        body: new URLSearchParams({
          ...base,
          _csrf: 'bad',
        }).toString(),
      }),
    )) as Response;
    t.equal(rejected.status, 403, 'bad csrf token is rejected');
  });
  it('rejects tampered sealed embedded state and ignores replayed nonces', async (t) => {
    const { app, runs } = makeSecureApp();
    const first = (await app.handle(new Request('http://local/secure'))) as Response;
    const html = await first.text();
    const cookie = cookieHeader(first);
    const base = {
      _view: hidden(html, '_view'),
      _ver: hidden(html, '_ver'),
      _nonce: hidden(html, '_nonce'),
      _csrf: hidden(html, '_csrf'),
      $token: hidden(html, '$token'),
    };
    const tampered = (await app.handle(
      new Request('http://local/secure?_action=secure-view.add', {
        method: 'POST',
        headers: {
          cookie,
          accept: 'text/event-stream',
          'content-type': 'application/x-www-form-urlencoded',
          origin: 'http://local',
          'sec-fetch-site': 'same-origin',
        },
        body: new URLSearchParams({
          ...base,
          $token: 'bad',
        }).toString(),
      }),
    )) as Response;
    t.equal(tampered.status, 400, 'tampered sealed embed rejects');
    t.equal(runs(), 0, 'handler did not run for tampered embed');
    const ok = (await app.handle(
      new Request('http://local/secure?_action=secure-view.add', {
        method: 'POST',
        headers: {
          cookie,
          accept: 'text/event-stream',
          'content-type': 'application/x-www-form-urlencoded',
          origin: 'http://local',
          'sec-fetch-site': 'same-origin',
        },
        body: new URLSearchParams(base).toString(),
      }),
    )) as Response;
    t.equal(ok.status, 200, 'first submit succeeds');
    t.equal(runs(), 1, 'handler ran once');
    const replay = (await app.handle(
      new Request('http://local/secure?_action=secure-view.add', {
        method: 'POST',
        headers: {
          cookie,
          accept: 'text/event-stream',
          'content-type': 'application/x-www-form-urlencoded',
          origin: 'http://local',
          'sec-fetch-site': 'same-origin',
        },
        body: new URLSearchParams(base).toString(),
      }),
    )) as Response;
    t.equal(replay.status, 200, 'replay short-circuits as a no-op stream');
    t.equal(runs(), 1, 'handler did not run twice');
  });

  it('sets Secure on CSRF cookies for HTTPS renders and stream-caps chunked JSON action bodies', async (t) => {
    const app = new App();
    const ui = app
      .value('cookies', cookies())
      .value(
        'session',
        sessions({
          store: memoryStore({ namespace: 'cap-sessions' }),
          keys: [{ id: 'test', secret: 'cap-session-secret' }],
          ttlMs: 6e4,
        }),
      )
      .layer(
        webUI({
          store: memoryStore(),
          secret: 'https-cap-secret',
          maxActionBytes: 128,
        }),
      );
    const v = view({
      id: 'cap-view',
      state: () => ({ n: new Signal<unknown>(0) }),
      actions: {
        bump: {
          handler({ state }) {
            state.n!.set((n: unknown) => Number(n) + 1);
          },
        },
      },
      render({ state, actions }) {
        return h('form', { action: actions.bump }, h('button', null, String(state.n!.get())));
      },
    });
    ui.get('/cap').handle(page((ctx) => h('main', null, v.mount(ctx))));
    ui.post('/cap').handle(page((ctx) => h('main', null, v.mount(ctx))));

    const httpsPage = (await app.handle(
      new Request('https://secure.local/cap') as never,
    )) as unknown as Response;
    const setCookies = httpsPage.headers.getSetCookie();
    t.ok(
      setCookies.some((c) => c.startsWith('fi_csrf=') && c.includes('Secure')),
      'HTTPS render sets Secure on fi_csrf cookie',
    );

    const cookie = cookieHeader(httpsPage);
    let pulls = 0;
    const hugeChunkedBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        if (pulls > 100) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(64).fill(97));
      },
    });
    const oversized = (await app.handle(
      new Request('https://secure.local/cap?_action=cap-view.bump', {
        method: 'POST',
        headers: {
          cookie,
          'content-type': 'application/json',
          origin: 'https://secure.local',
          'sec-fetch-site': 'same-origin',
        },
        body: hugeChunkedBody,
        duplex: 'half',
      } as RequestInit) as never,
    )) as unknown as Response;
    t.equal(oversized.status, 413, 'oversized chunked JSON action returns 413');
    t.ok(pulls <= 4, `action stream aborted early after exceeding maxActionBytes (pulls=${pulls})`);
  });
});
