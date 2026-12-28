import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

// Mock MyGo Music host environment before importing plugin
const storage = new Map();
const settings = new Map();
let mockWebSignIn = async () => {
  throw new Error('webSignIn not mocked');
};

globalThis.host = {
  platform: 'harmonyos',
  arch: 'arm64',
  dir: '/tmp/huawei-music',
  dataDir: '/tmp/huawei-music-data',
  storage: {
    get(k) { return storage.get(k); },
    set(k, v) { storage.set(k, v); },
    remove(k) { storage.delete(k); }
  },
  setting(k) { return settings.get(k) || ''; },
  language() { return 'zh-CN'; },
  t(s) { return s; },
  openURL() {},
  signInPrompt() {},
  webSignIn(opts) { return mockWebSignIn(opts); }
};

let fetchHandler = null;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (fetchHandler) return fetchHandler(String(url), init || {});
  return realFetch(url, init);
};

const plugin = await import('../index.js');

function jsonRes(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function resetMocks() {
  storage.clear();
  settings.clear();
  fetchHandler = null;
  mockWebSignIn = async () => {
    throw new Error('webSignIn not mocked');
  };
}

test('OAuth2 PKCE signIn with redirectPrefix verifies S256 challenge and exchanges session', async () => {
  resetMocks();
  let capturedAuthUrl = '';
  let capturedTokenBody = '';
  let capturedDigest = '';

  mockWebSignIn = async (opts) => {
    assert.equal(opts.redirectPrefix, 'hms://redirect_uri');
    capturedAuthUrl = opts.url;
    const u = new URL(opts.url);
    assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
    const state = u.searchParams.get('state');
    return { redirectUrl: `hms://redirect_uri?code=AUTH_CODE_123&state=${state}` };
  };

  const fakeIdPayload = Buffer.from(JSON.stringify({
    sub: 'uid-1',
    display_name: 'Molly Tester',
    picture: 'https://contentcenter-drcn.dbankcdn.cn/avatar.png'
  })).toString('base64url');
  const fakeIdToken = `eyJhbGciOiJSUzI1NiJ9.${fakeIdPayload}.sig`;

  fetchHandler = async (url, init) => {
    if (url.includes('/oauth2/v3/token')) {
      capturedTokenBody = String(init.body || '');
      return jsonRes({ access_token: 'AT_XYZ', id_token: fakeIdToken, expires_in: 3600 });
    }
    if (url.includes('/userinfo/loginex')) {
      capturedDigest = init.headers.Authorization;
      const body = JSON.parse(init.body);
      assert.equal(body.accessToken, 'AT_XYZ');
      return jsonRes({
        result: { resultCode: '000000', resultMessage: 'Success!' },
        token: 'MUSIC_SESSION_TOK',
        snsUserID: 'SNS_9988',
        expireTime: '20991231235959'
      });
    }
    if (url.includes('/subscription/detail')) {
      return jsonRes({
        result: { resultCode: '000000' },
        domainSubInfos: [
          {
            domainType: '6',
            subInfos: [
              {
                validDate: '20991231235959',
                productInfo: { productType: '6', productName: '超级音乐会员' }
              }
            ]
          }
        ]
      });
    }
    throw new Error('Unexpected URL: ' + url);
  };

  const acc = await plugin.signIn();
  assert.equal(acc.id, 'SNS_9988');
  assert.equal(acc.name, 'Molly Tester · 超级音乐会员');
  assert.equal(acc.imageUrl, 'https://contentcenter-drcn.dbankcdn.cn/avatar.png');

  // Verify pure-JS SHA-256 PKCE S256 matches Node's native crypto.createHash('sha256')
  const tokenParams = new URLSearchParams(capturedTokenBody);
  const verifier = tokenParams.get('code_verifier');
  const expectedChallenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const sentChallenge = new URL(capturedAuthUrl).searchParams.get('code_challenge');
  assert.equal(sentChallenge, expectedChallenge);
  assert.match(capturedDigest, /^Digest username=app-music-baseline, nonce=[0-9a-f]{48}, created=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);

  const loadedAcc = await plugin.account();
  assert.equal(loadedAcc.id, 'SNS_9988');

  await plugin.signOut();
  assert.equal(await plugin.account(), null);
});

test('signIn rejects OAuth state mismatch', async () => {
  resetMocks();
  mockWebSignIn = async () => ({ redirectUrl: 'hms://redirect_uri?code=BAD&state=wrong-state' });
  await assert.rejects(() => plugin.signIn(), /state mismatch/i);
});

test('manualAuth fallback accepts session JSON directly', async () => {
  resetMocks();
  settings.set('manualAuth', JSON.stringify({
    token: 'MANUAL_TOK',
    snsUserID: 'USER_42',
    expireTime: '20990101000000',
    name: 'Desktop User'
  }));
  fetchHandler = async (url) => {
    if (url.includes('/subscription/detail')) {
      return jsonRes({ result: { resultCode: '000000' }, domainSubInfos: [] });
    }
    throw new Error('Unexpected URL: ' + url);
  };
  const acc = await plugin.signIn();
  assert.equal(acc.id, 'USER_42');
  assert.equal(acc.name, 'Desktop User');
});

test('search normalizes tracks (with contentExInfo duration), albums, artists, and playlists', async () => {
  resetMocks();
  fetchHandler = async (url, init) => {
    const reqBody = JSON.parse(init.body);
    if (reqBody.contentType === '1') {
      return jsonRes({
        result: { resultCode: '000000' },
        hasNextPage: true,
        songSimpleInfos: [
          {
            contentID: '1082313',
            contentName: '稻香',
            albumID: '100606',
            albumName: '魔杰座',
            artistID: ['6478'],
            artistName: '周杰伦',
            picture: { bigImgURL: 'http://image.tingmall.com/cover.jpg' },
            contentExInfo: JSON.stringify({
              completeFileInfos: { '1': { duration: '223' } }
            })
          }
        ]
      });
    }
    if (reqBody.contentType === '2') {
      return jsonRes({
        result: { resultCode: '000000' },
        hasNextPage: false,
        albumSimpleInfos: [
          {
            contentID: '100606',
            contentName: '魔杰座',
            artistID: ['6478'],
            artistName: '周杰伦',
            picture: { bigImgURL: 'https://contentcenter-drcn.dbankcdn.cn/a.webp' },
            contentExInfo: JSON.stringify({ publishtime: '20081015000000' })
          }
        ]
      });
    }
    if (reqBody.contentType === '4') {
      return jsonRes({
        result: { resultCode: '000000' },
        hasNextPage: false,
        musicListSimpleInfos: [
          {
            contentID: 'u.ABC123',
            contentName: '华语精选',
            contentType: '4',
            picture: { bigImgURL: 'https://contentcenter-drcn.dbankcdn.cn/p.webp' }
          }
        ]
      });
    }
    return jsonRes({ result: { resultCode: '000000' }, artistSimpleInfos: [] });
  };

  const trackRes = await plugin.search({ query: '稻香', kind: 'tracks', offset: 0 });
  assert.equal(trackRes.tracks.length, 1);
  assert.equal(trackRes.tracks[0].duration, 223000);
  assert.equal(trackRes.tracks[0].album.imageUrl, 'https://image.tingmall.com/cover.jpg');
  assert.equal(trackRes.tracks[0].artists[0].id, '6478');
  assert.equal(trackRes.more, true);

  const albumRes = await plugin.search({ query: '魔杰座', kind: 'albums', offset: 0 });
  assert.equal(albumRes.albums[0].id, '100606');
  assert.equal(albumRes.albums[0].released, '2008-10-15');

  const plRes = await plugin.search({ query: '华语', kind: 'playlists', offset: 0 });
  assert.equal(plRes.playlists[0].id, 'u.ABC123');
  assert.equal(plRes.playlists[0].mine, false);
});

test('lyrics parses Huawei .hmrc word-by-word timestamps, Cantonese romanization, and foreign translation', async () => {
  resetMocks();
  const sampleHmrc = [
    '[ti:Sample]',
    '[1000,2500]<0,500>偏<500,600>偏 ^pin pin',
    '[4000,3000]<0,400>Hello <400,600>world ^<0,200>你<200,200>好世界'
  ].join('\n');
  const sampleLrc = '[00:01.00]偏偏\n[00:04.00]Hello world';

  fetchHandler = async (url) => {
    if (url.includes('/song/detail/bysongcode')) {
      return jsonRes({
        result: { resultCode: '000000' },
        songInfo: {
          contentID: 'L1',
          contentName: 'Sample',
          lyrics: JSON.stringify({
            lineByLineLyric: 'https://lyric.tingmall.com/sample.lrc',
            wordByWordLyric: 'https://music-pics-drcn.dbankcdn.cn/sample.hmrc'
          })
        }
      });
    }
    if (url.endsWith('.hmrc')) return new Response(sampleHmrc, { status: 200 });
    if (url.endsWith('.lrc')) return new Response(sampleLrc, { status: 200 });
    throw new Error('Unexpected URL: ' + url);
  };

  const res = await plugin.lyrics({ id: 'L1' });
  assert.equal(res.lrc, sampleLrc);
  assert.equal(res.lines.length, 2);
  // Cantonese line keeps text clean without "^pin pin"
  assert.equal(res.lines[0].text, '偏偏');
  assert.equal(res.lines[0].translation, undefined);
  assert.deepEqual(res.lines[0].words, [
    { start: 1000, end: 1500, text: '偏' },
    { start: 1500, end: 2100, text: '偏' }
  ]);
  // Foreign line extracts Chinese translation with stripped word tags
  assert.equal(res.lines[1].text, 'Hello world');
  assert.equal(res.lines[1].translation, '你好世界');
  assert.equal(res.lines[1].words[1].start, 4400);
  assert.equal(res.lines[1].words[1].end, 5000);
});

test('stream falls back across quality tiers and distinguishes full tracks from preview URLs', async () => {
  resetMocks();
  storage.set('hw_session_v1', {
    token: 'TOK',
    snsUserID: 'U1',
    expireTime: '20990101000000',
    expireMs: Date.UTC(2099, 0, 1)
  });

  const tried = [];
  fetchHandler = async (url, init) => {
    if (url.includes('/file/bycontentcode')) {
      const body = JSON.parse(init.body);
      tried.push(body.qualityType);
      if (body.qualityType === '3') {
        return jsonRes({
          result: { resultCode: '000000' },
          fileURL: 'https://audio.dbankcdn.cn/preview/1082313.mp3',
          playQuality: '1',
          type: 'mp3'
        });
      }
      return jsonRes({
        result: { resultCode: '000000' },
        fileURL: 'https://audio.dbankcdn.cn/full/1082313.mp3',
        playQuality: '2',
        auditionTime: 30000,
        type: '1'
      });
    }
    throw new Error('Unexpected URL: ' + url);
  };

  const info = await plugin.stream({ id: '1082313', quality: 'lossless' });
  assert.deepEqual(tried, ['3', '2']);
  assert.equal(info.url, 'https://audio.dbankcdn.cn/full/1082313.mp3');
  assert.equal(info.quality, 'high');
  assert.equal(info.bitRate, 320);
});

test('playlist CRUD and favorites hit verified Huawei endpoints', async () => {
  resetMocks();
  storage.set('hw_session_v1', {
    token: 'TOK',
    snsUserID: 'U1',
    expireTime: '20990101000000',
    expireMs: Date.UTC(2099, 0, 1)
  });

  const calls = [];
  fetchHandler = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null });
    if (url.includes('/playlist/create')) {
      return jsonRes({ result: { resultCode: '000000' }, playListID: 'PL_NEW_1' });
    }
    if (url.includes('/favorite/simple/all')) {
      return jsonRes({
        result: { resultCode: '000000' },
        favoriteInfos: [{ contentID: '1082313', contentName: '稻香' }]
      });
    }
    if (url.includes('/favorite/simple/exist')) {
      return jsonRes({ result: { resultCode: '000000' }, exist: '1' });
    }
    return jsonRes({ result: { resultCode: '000000' } });
  };

  const created = await plugin.createPlaylist({ name: 'My Jasmine Mix' });
  assert.equal(created.id, 'PL_NEW_1');
  assert.equal(created.mine, true);

  await plugin.addToPlaylist({ id: 'PL_NEW_1', trackIds: ['1082313'] });
  await plugin.removeFromPlaylist({ id: 'PL_NEW_1', trackIds: ['1082313'] });
  await assert.rejects(() => plugin.savePlaylist({ id: 'PL_NEW_1', on: false }), /cannot be unsaved/i);
  await plugin.deletePlaylist({ id: 'PL_NEW_1' });

  const likedMap = await plugin.isLiked({ ids: ['1082313'] });
  assert.equal(likedMap['1082313'], true);
  await plugin.like({ id: '1082313', on: false });

  assert.ok(calls.some((c) => c.url.includes('/playlist/song/create')));
  assert.ok(calls.some((c) => c.url.includes('/playlist/song/delete')));
  assert.ok(calls.some((c) => c.url.includes('/playlist/delete')));
  assert.ok(calls.some((c) => c.url.includes('/favorite/delete') && c.body.contentID === '1082313'));
});

test('desktop MyGo Music uses Huawei OAuth2 Device Flow QR code with PKCE automatically', async () => {
  resetMocks();
  const origPrompt = globalThis.host.signInPrompt;
  const prompts = [];
  globalThis.host.signInPrompt = (p) => { prompts.push(p); };
  mockWebSignIn = async () => {
    throw new Error("webSignIn needs the names of the cookies that say it's done, as until");
  };

  let sentChallenge = '';
  let pollCount = 0;
  fetchHandler = async (url, init) => {
    if (url.includes('/oauth2/v3/device/code')) {
      const body = new URLSearchParams(String(init.body || ''));
      assert.equal(body.get('client_id'), '101444301');
      assert.equal(body.get('code_challenge_method'), 'S256');
      sentChallenge = body.get('code_challenge');
      return jsonRes({
        interval: 0.01,
        device_code: 'DEV_CODE_ABC',
        user_code: 'ABCD1234',
        expire_in: 1800,
        scan_expire_in: 120,
        verification_url: 'https://oauth-login1.cloud.huawei.com/oauth2/v3/device'
      });
    }
    if (url.includes('/oauth2/v3/token')) {
      pollCount++;
      const body = new URLSearchParams(String(init.body || ''));
      assert.equal(body.get('grant_type'), 'device_code');
      assert.equal(body.get('code'), 'DEV_CODE_ABC');
      const verifier = body.get('code_verifier');
      assert.equal(crypto.createHash('sha256').update(verifier).digest('base64url'), sentChallenge);
      if (pollCount === 1) {
        return jsonRes({ error: 1101, error_description: 'user code not scan', sub_error: 20411 }, 400);
      }
      if (pollCount === 2) {
        return jsonRes({ error: 1101, error_description: 'user consent not exist', sub_error: 20412 }, 400);
      }
      return jsonRes({ access_token: 'AT_DEVICE_QR', expires_in: 3600 });
    }
    if (url.includes('/userinfo/loginex')) {
      return jsonRes({
        result: { resultCode: '000000' },
        token: 'QR_TOK',
        snsUserID: 'QR_UID',
        expireTime: '20991231235959'
      });
    }
    if (url.includes('/subscription/detail')) {
      return jsonRes({ result: { resultCode: '000000' }, domainSubInfos: [] });
    }
    throw new Error('Unexpected URL: ' + url);
  };

  try {
    // Even if a stale consumed loginCallback?ticket=... URL was left in manualAuth,
    // signIn should seamlessly proceed to QR Device Flow instead of trapping the user.
    settings.set('manualAuth', 'https://oauth-login1.cloud.huawei.com/oauth2/v3/loginCallback?ticket=1ST-STALE-cas');
    const acc = await plugin.signIn();
    assert.equal(acc.id, 'QR_UID');
    assert.equal(pollCount, 3);
    assert.ok(prompts.length >= 2);
    assert.equal(prompts[0].qr, 'https://oauth-login1.cloud.huawei.com/oauth2/v3/device?user_code=ABCD1234');
    assert.ok(prompts[0].text.includes('ABCD1234'));
    assert.ok(prompts[1].text.includes('Confirm'));
  } finally {
    globalThis.host.signInPrompt = origPrompt;
  }
});

test('desktop fallback waits with signInPrompt when device_code fails and resolves on manualAuth callback', async () => {
  resetMocks();
  let openedUrl = '';
  let promptText = '';
  const origOpenURL = globalThis.host.openURL;
  const origPrompt = globalThis.host.signInPrompt;
  globalThis.host.openURL = (u) => { openedUrl = u; };
  globalThis.host.signInPrompt = (p) => { promptText = p.text; };
  mockWebSignIn = async () => {
    throw new Error("webSignIn needs the names of the cookies that say it's done, as until");
  };

  let tokenExchangeCalls = 0;
  fetchHandler = async (url) => {
    if (url.includes('/oauth2/v3/device/code')) {
      return jsonRes({ error: 500, error_description: 'service unavailable' }, 503);
    }
    if (url.includes('/oauth2/v3/token')) {
      tokenExchangeCalls++;
      return jsonRes({ access_token: 'AT_DESKTOP', expires_in: 3600 });
    }
    if (url.includes('/userinfo/loginex')) {
      return jsonRes({
        result: { resultCode: '000000' },
        token: 'DESKTOP_TOK',
        snsUserID: 'DESKTOP_UID',
        expireTime: '20991231235959'
      });
    }
    if (url.includes('/subscription/detail')) {
      return jsonRes({ result: { resultCode: '000000' }, domainSubInfos: [] });
    }
    throw new Error('Unexpected URL: ' + url);
  };

  try {
    const signInPromise = plugin.signIn();
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(openedUrl.includes('oauth-login.platform.hicloud.com'));
    assert.ok(promptText.includes('hms://redirect_uri'));

    const state = new URL(openedUrl).searchParams.get('state');
    const cbUrl = `hms://redirect_uri?code=DESK_CODE_1&state=${state}`;
    settings.set('manualAuth', cbUrl);
    await plugin.setSetting({ key: 'manualAuth', value: cbUrl });

    const acc = await signInPromise;
    assert.equal(acc.id, 'DESKTOP_UID');
    assert.equal(tokenExchangeCalls, 1);

    // Clicking signIn again with the same already-applied callback must not re-exchange the consumed code
    const accAgain = await plugin.signIn();
    assert.equal(accAgain.id, 'DESKTOP_UID');
    assert.equal(tokenExchangeCalls, 1);
  } finally {
    globalThis.host.openURL = origOpenURL;
    globalThis.host.signInPrompt = origPrompt;
  }
});

test('manualAuth exchanges loginCallback?ticket=... URL (including authorizeConfirm step)', async () => {
  resetMocks();
  const origOpenURL = globalThis.host.openURL;
  const origPrompt = globalThis.host.signInPrompt;
  let openedUrl = '';
  globalThis.host.openURL = (u) => { openedUrl = u; };
  globalThis.host.signInPrompt = () => {};
  mockWebSignIn = async () => {
    throw new Error("webSignIn needs the names of the cookies that say it's done, as until");
  };

  let ajaxLoginBody = '';
  let confirmCalled = false;
  fetchHandler = async (url, init) => {
    if (url.includes('/oauth2/v3/device/code')) {
      return jsonRes({ error: 500 }, 503);
    }
    if (url === 'https://oauth-login1.cloud.huawei.com/oauth2/ajax/login') {
      assert.equal(init.headers.interfaceVersion, 'v3');
      ajaxLoginBody = String(init.body || '');
      return jsonRes({
        isSuccess: 'true',
        cVersion: '6.1.0.300',
        signatureInfo: { client_id: '101444301', flowID: 'FLOW_1', v: 'SIG_1' }
      });
    }
    if (url === 'https://oauth-login1.cloud.huawei.com/oauth2/ajax/authorizeConfirm') {
      confirmCalled = true;
      const state = new URL(openedUrl).searchParams.get('state');
      return jsonRes({
        isSuccess: 'true',
        code: `hms://redirect_uri?code=CODE_FROM_CONFIRM&state=${state}`
      });
    }
    if (url.includes('/oauth2/v3/token')) {
      assert.ok(String(init.body || '').includes('code=CODE_FROM_CONFIRM'));
      return jsonRes({ access_token: 'AT_FROM_TICKET', expires_in: 3600 });
    }
    if (url.includes('/userinfo/loginex')) {
      return jsonRes({
        result: { resultCode: '000000' },
        token: 'TICKET_TOK',
        snsUserID: 'TICKET_UID',
        expireTime: '20991231235959'
      });
    }
    if (url.includes('/subscription/detail')) {
      return jsonRes({ result: { resultCode: '000000' }, domainSubInfos: [] });
    }
    throw new Error('Unexpected URL: ' + url);
  };

  try {
    const signInPromise = plugin.signIn();
    await new Promise((r) => setTimeout(r, 80));
    const state = new URL(openedUrl).searchParams.get('state');
    const loginCallbackUrl =
      `https://oauth-login1.cloud.huawei.com/oauth2/v3/loginCallback?client_id=101444301&state=${state}&ticket=1ST-MOCK-TICKET-cas&siteID=1&countryCode=CN`;
    settings.set('manualAuth', loginCallbackUrl);
    await plugin.setSetting({ key: 'manualAuth', value: loginCallbackUrl });

    const acc = await signInPromise;
    assert.equal(acc.id, 'TICKET_UID');
    assert.ok(ajaxLoginBody.includes('ticket=1ST-MOCK-TICKET-cas'));
    assert.equal(confirmCalled, true);
  } finally {
    globalThis.host.openURL = origOpenURL;
    globalThis.host.signInPrompt = origPrompt;
  }
});

test('filters offline tracks from similar recommendations and localizes offline stream errors', async () => {
  resetMocks();
  storage.set('hw_session_v1', {
    token: 'VALID_TOK',
    snsUserID: 'UID_1',
    expireTime: '20991231235959',
    updatedAt: Date.now()
  });

  fetchHandler = async (url) => {
    if (url.includes('/recentlyplayed/query')) {
      return jsonRes({
        result: { resultCode: '000000' },
        contentSimpleInfos: [
          { contentID: 'SEED_1', contentName: '星河叹', status: '1', artistNames: ['黄龄'] }
        ]
      });
    }
    if (url.includes('/song/detail/bysongcode')) {
      const code = new URL(url).searchParams.get('songCode');
      if (code === 'SEED_1') {
        return jsonRes({
          result: { resultCode: '000000' },
          songInfo: {
            contentID: 'SEED_1',
            contentName: '星河叹',
            status: '1',
            contentExInfo: JSON.stringify({
              associations: {
                similarTracks: 'OFF_0,GHOST_ID,REST_2,OK_1,OK_2'
              }
            })
          }
        });
      }
      if (code === 'OFF_0') {
        return jsonRes({
          result: { resultCode: '000000' },
          songInfo: { contentID: 'OFF_0', contentName: '加速度', status: '0' }
        });
      }
      if (code === 'REST_2') {
        return jsonRes({
          result: { resultCode: '000000' },
          songInfo: { contentID: 'REST_2', contentName: '默', status: '2' }
        });
      }
      if (code === 'GHOST_ID') {
        return jsonRes({ result: { resultCode: '000000' } });
      }
      if (code === 'OK_1' || code === 'OK_2') {
        return jsonRes({
          result: { resultCode: '000000' },
          songInfo: { contentID: code, contentName: `Online ${code}`, status: '1' }
        });
      }
    }
    if (url.includes('/music-play-service/v3/service/file/bycontentcode')) {
      return jsonRes({
        result: { resultCode: '200001', resultMessage: 'Content is offline!' }
      });
    }
    return jsonRes({ result: { resultCode: '000000' }, playlistInfos: [], songSimpleInfos: [], albumInfos: [] });
  };

  const homeData = await plugin.home();
  const simSec = homeData.sections.find((s) => s.title === 'Similar to Your Listening');
  assert.ok(simSec, 'Expected similar tracks section');
  assert.deepEqual(simSec.tracks.map((t) => t.id), ['OK_1', 'OK_2']);

  await assert.rejects(
    () => plugin.stream({ id: 'OFF_0', quality: 'high' }),
    (err) => err && err.code === 'unavailable' && /no longer available on Huawei Music/i.test(err.message)
  );
});

test('does not wipe session on 403, 990000, vague text, or stream 401; clears only on confirmed core auth failure with redacted logs', async () => {
  resetMocks();
  const logged = [];
  const origLog = globalThis.host.log;
  globalThis.host.log = (level, msg) => logged.push({ level, msg });

  const seedSession = () => storage.set('hw_session_v1', {
    token: 'SUPER_SECRET_TOKEN_1234567890_ABCDEFGHIJK',
    snsUserID: 'UID_SAFE_1',
    expireTime: '20991231235959',
    updatedAt: Date.now()
  });

  try {
    // 1. HTTP 403 on recent() must NOT clear session
    seedSession();
    fetchHandler = async () => new Response(JSON.stringify({
      result: { resultCode: '403', resultMessage: 'Forbidden by gateway' }
    }), { status: 403, headers: { 'Content-Type': 'application/json' } });
    await assert.rejects(() => plugin.recent(), (err) => err && err.code === 'unavailable');
    assert.ok(storage.get('hw_session_v1'), '403 must not wipe session');

    // 2. Generic code 990000 or vague message with "login"/"expire" must NOT clear session
    fetchHandler = async () => jsonRes({
      result: { resultCode: '990000', resultMessage: 'login check busy, cache expire retry' }
    });
    await assert.rejects(() => plugin.playlists(), (err) => err && err.code === 'network');
    assert.ok(storage.get('hw_session_v1'), '990000 must not wipe session');

    // 3. Explicit 401 on non-core stream() throws signIn and logs redacted warning, but keeps session
    fetchHandler = async () => new Response(JSON.stringify({
      result: { resultCode: '000401', resultMessage: 'token=SUPER_SECRET_TOKEN_1234567890_ABCDEFGHIJK expired' }
    }), { status: 401, headers: { 'Content-Type': 'application/json' } });
    await assert.rejects(() => plugin.stream({ id: 'SONG_1', quality: 'high' }), (err) => err && err.code === 'signIn');
    assert.ok(storage.get('hw_session_v1'), 'stream 401 must not wipe session');

    // 4. Explicit 401 on core read (recent) logs redacted detail and clears session
    await assert.rejects(() => plugin.recent(), (err) => err && err.code === 'signIn');
    assert.equal(storage.get('hw_session_v1'), undefined, 'core 401 must clear session');

    // Ensure no raw token leaked to diagnostic logs
    assert.ok(logged.length >= 3, 'Expected sanitized diagnostic warnings');
    for (const entry of logged) {
      assert.ok(!entry.msg.includes('SUPER_SECRET_TOKEN'), 'Diagnostic log must redact tokens');
    }
  } finally {
    globalThis.host.log = origLog;
  }
});

test('supports hires (q=5) and spatial Audio Vivid (q=13) with safe fallback and preview filtering', async () => {
  resetMocks();
  storage.set('hw_session_v1', {
    token: 'VALID_TOK_FOR_QUALITY_TEST',
    snsUserID: 'UID_Q_1',
    expireTime: '20991231235959',
    updatedAt: Date.now()
  });

  // 1. spatial selects q=13 Audio Vivid MP4 first
  settings.set('quality', 'spatial');
  const spatialCalls = [];
  fetchHandler = async (url, init) => {
    const body = JSON.parse(init.body || '{}');
    spatialCalls.push(body.qualityType);
    return jsonRes({
      result: { resultCode: '000000' },
      fileURL: 'https://music-atsongs-drcn.dbankcdn.cn/track/spatial_13.mp4',
      playQuality: '13',
      type: '1'
    });
  };
  const sp = await plugin.stream({ id: '45223730', quality: 'lossless' });
  assert.deepEqual(spatialCalls, ['13']);
  assert.equal(sp.type, 'mp4');
  assert.equal(sp.quality, 'spatial');
  assert.equal(sp.codec, 'av3a');
  assert.equal(sp.label, 'AUDIO VIVID');
  assert.equal(sp.bitRate, 900);

  // 2. spatial falls back from unavailable q=13 to q=5 (24bit Hi-Res FLAC)
  const fallbackCalls = [];
  fetchHandler = async (url, init) => {
    const body = JSON.parse(init.body || '{}');
    fallbackCalls.push(body.qualityType);
    if (body.qualityType === '13') {
      return jsonRes({ result: { resultCode: '200004', resultMessage: 'Content file is not correct' } });
    }
    if (body.qualityType === '5') {
      return jsonRes({
        result: { resultCode: '000000' },
        fileURL: 'https://music-atsongs-drcn.dbankcdn.cn/track/hires_5.flac',
        playQuality: '5',
        type: '1'
      });
    }
    throw new Error('Unexpected qualityType: ' + body.qualityType);
  };
  const hr = await plugin.stream({ id: '45223730', quality: 'lossless' });
  assert.deepEqual(fallbackCalls, ['13', '5']);
  assert.equal(hr.type, 'flac');
  assert.equal(hr.quality, 'hires');
  assert.equal(hr.label, 'HI-RES');
  assert.equal(hr.bitRate, 1500);

  // 3. hires rejects silent preview downgrade (type=2) and falls back to q=3 SQ FLAC
  settings.set('quality', 'hires');
  const hiresCalls = [];
  fetchHandler = async (url, init) => {
    const body = JSON.parse(init.body || '{}');
    hiresCalls.push(body.qualityType);
    if (body.qualityType === '5') {
      return jsonRes({
        result: { resultCode: '000000' },
        fileURL: 'https://music-pics-drcn.dbankcdn.cn/preview/clip.mp3',
        playQuality: '1',
        type: '2'
      });
    }
    return jsonRes({
      result: { resultCode: '000000' },
      fileURL: 'https://music-common-drcn.dbankcdn.cn/track/sq_3.flac',
      playQuality: '3',
      type: '1'
    });
  };
  const sq = await plugin.stream({ id: '6510211', quality: 'high' });
  assert.deepEqual(hiresCalls, ['5', '3']);
  assert.equal(sq.type, 'flac');
  assert.equal(sq.quality, 'lossless');
  assert.equal(sq.bitRate, 960);
});

test('retries transient 990000 System error with backoff and fails fast across stream fallback tiers', async () => {
  resetMocks();
  storage.set('hw_session_v1', {
    token: 'VALID_TOK_FOR_RETRY_TEST',
    snsUserID: 'UID_RETRY_1',
    expireTime: '20991231235959',
    updatedAt: Date.now()
  });

  // 1. First two calls return 990000, third succeeds transparently
  let attempts = 0;
  fetchHandler = async () => {
    attempts++;
    if (attempts < 3) {
      return jsonRes({ result: { resultCode: '990000', resultMessage: 'System error!' } });
    }
    return jsonRes({ result: { resultCode: '000000' }, favoriteInfos: [] });
  };
  const likedRes = await plugin.liked();
  assert.equal(attempts, 3);
  assert.deepEqual(likedRes.tracks, []);
  assert.ok(storage.get('hw_session_v1'), '990000 retry must keep session');

  // 2. Persistent 990000 in stream() stays on the first quality tier: 3 backoff attempts +
  //    1 anonymous wake + 1 alternate-host fallback, then fails fast with the friendly busy error
  settings.set('quality', 'spatial');
  let streamAttempts = 0;
  const streamedTiers = new Set();
  fetchHandler = async (url, init) => {
    streamAttempts++;
    if (String(url).includes('/file/bycontentcode') && init && init.body) {
      streamedTiers.add(JSON.parse(init.body).qualityType);
    }
    return jsonRes({ result: { resultCode: '990000', resultMessage: 'System error!' } });
  };
  await assert.rejects(
    () => plugin.stream({ id: '45223730', quality: 'lossless' }),
    (err) => err && err.code === 'network' && /temporarily busy/i.test(err.message)
  );
  assert.deepEqual([...streamedTiers], ['13'], 'Must not fan out 990000 across all 5 quality tiers');
  assert.equal(streamAttempts, 5, '3 primary retries + 1 anonymous wake + 1 alternate-host fallback');
});

test('isLiked batches into 1 favorite/simple/all call and stops immediately on 990000 with zero retries', async () => {
  resetMocks();
  storage.set('hw_session_v1', {
    token: 'VALID_TOK_FOR_ISLIKED_TEST',
    snsUserID: 'UID_LIKED_1',
    expireTime: '20991231235959',
    updatedAt: Date.now()
  });

  // Reset cached liked set via signOut then re-seed session
  await plugin.signOut();
  storage.set('hw_session_v1', {
    token: 'VALID_TOK_FOR_ISLIKED_TEST',
    snsUserID: 'UID_LIKED_1',
    expireTime: '20991231235959',
    updatedAt: Date.now()
  });

  let callCount = 0;
  fetchHandler = async (url) => {
    callCount++;
    assert.ok(url.includes('/favorite/simple/all'), 'Expected batched favorite/simple/all, got ' + url);
    return jsonRes({
      result: { resultCode: '000000' },
      favoriteInfos: [{ contentID: 'S_2', contentName: 'Track 2' }, { contentID: 'S_10', contentName: 'Track 10' }]
    });
  };
  const ids = Array.from({ length: 20 }, (_, i) => `S_${i + 1}`);
  const map1 = await plugin.isLiked({ ids });
  assert.equal(callCount, 1, 'Expected exactly 1 network call for 20 track IDs');
  assert.equal(map1.S_2, true);
  assert.equal(map1.S_10, true);
  assert.equal(map1.S_1, false);

  // Subsequent lookup hits warm cache with 0 network calls
  const map2 = await plugin.isLiked({ ids: ['S_2', 'S_5'] });
  assert.equal(callCount, 1, 'Expected cache hit with 0 extra network calls');
  assert.equal(map2.S_2, true);
  assert.equal(map2.S_5, false);

  // Reset cache and verify 990000 fails fast with 1 attempt (no retry storm)
  await plugin.signOut();
  storage.set('hw_session_v1', {
    token: 'VALID_TOK_FOR_ISLIKED_TEST',
    snsUserID: 'UID_LIKED_1',
    expireTime: '20991231235959',
    updatedAt: Date.now()
  });
  let stormCalls = 0;
  fetchHandler = async () => {
    stormCalls++;
    return jsonRes({ result: { resultCode: '990000', resultMessage: 'System error!' } });
  };
  const map3 = await plugin.isLiked({ ids });
  assert.equal(stormCalls, 1, 'isLiked must not retry-storm on 990000');
  assert.equal(map3.S_1, false);
});

test('v0.1.9: caches home/recent/playlists, filters offline tracks, guards AUDIO VIVID mp4, wraps fetch errors, and cleans playlist kinds', async () => {
  resetMocks();
  await plugin.signOut();
  storage.set('hw_session_v1', {
    token: 'TOK_V19_SECRET_VALUE',
    snsUserID: 'UID_V19',
    expireTime: '20991231235959',
    updatedAt: Date.now()
  });

  // 1. Offline track filtering across search, album, artist, and public playlist
  fetchHandler = async (url) => {
    if (url.includes('/fuzzysearch')) {
      return jsonRes({
        result: { resultCode: '000000' },
        songSimpleInfos: [
          { contentID: 'ON_1', contentName: 'Online 1', status: '1' },
          { contentID: 'OFF_0', contentName: 'Offline 0', status: '0' },
          { contentID: 'OFF_2', contentName: 'Offline 2', status: '2' },
          { contentID: 'OMIT_1', contentName: 'Omitted Status' }
        ]
      });
    }
    if (url.includes('/album/detail/byalbumcode')) {
      return jsonRes({
        result: { resultCode: '000000' },
        albumInfoEx: {
          albumInfo: { albumID: 'AL_1', albumName: 'Album 1' },
          songSimpleInfos: [
            { contentID: 'AL_ON', contentName: 'Album Online', status: '1' },
            { contentID: 'AL_OFF', contentName: 'Album Offline', status: '0' }
          ]
        }
      });
    }
    if (url.includes('/artist/detail/byartistcode')) {
      return jsonRes({
        result: { resultCode: '000000' },
        artistInfoEx: {
          artistInfo: { artistID: 'AR_1', artistName: 'Artist 1' },
          songSimpleInfos: [
            { contentID: 'AR_ON', contentName: 'Artist Online', status: '1' },
            { contentID: 'AR_OFF', contentName: 'Artist Offline', status: '2' }
          ],
          albumSimpleInfos: []
        }
      });
    }
    if (url.includes('/song/simple/byartistcode')) {
      return jsonRes({
        result: { resultCode: '000000' },
        songSimpleInfos: [
          { contentID: 'AR_EXTRA_OFF', contentName: 'Extra Off', status: '0' },
          { contentID: 'AR_EXTRA_ON', contentName: 'Extra On', status: '1' }
        ]
      });
    }
    if (url.includes('/musiclist/detail/bymusiclistid')) {
      return jsonRes({
        result: { resultCode: '000000' },
        musicListInfoEx: {
          musicListDetail: { musicListID: 'u.pub1', musicListName: 'Public List' },
          songSimpleInfos: [
            { contentID: 'PL_ON', contentName: 'PL Online', status: '1' },
            { contentID: 'PL_OFF', contentName: 'PL Offline', status: '0' }
          ]
        }
      });
    }
    throw new Error('Unexpected URL: ' + url);
  };
  const sRes = await plugin.search({ query: 'test', kind: 'tracks' });
  assert.deepEqual(sRes.tracks.map((t) => t.id), ['ON_1', 'OMIT_1']);
  const alRes = await plugin.album({ id: 'AL_1' });
  assert.deepEqual(alRes.tracks.map((t) => t.id), ['AL_ON']);
  const arRes = await plugin.artist({ id: 'AR_1' });
  assert.deepEqual(arRes.tracks.map((t) => t.id), ['AR_ON', 'AR_EXTRA_ON']);
  const plPubRes = await plugin.playlist({ id: 'u.pub1' });
  assert.deepEqual(plPubRes.tracks.map((t) => t.id), ['PL_ON']);

  // 2. AUDIO VIVID badge requires mp4 container
  settings.set('quality', 'spatial');
  fetchHandler = async () => jsonRes({
    result: { resultCode: '000000' },
    fileURL: 'https://music-common-drcn.dbankcdn.cn/track/fallback.mp3',
    playQuality: '13',
    type: '1'
  });
  const mp3Misreported = await plugin.stream({ id: 'S_MP3', quality: 'lossless' });
  assert.equal(mp3Misreported.type, 'mp3');
  assert.notEqual(mp3Misreported.quality, 'spatial');
  assert.equal(mp3Misreported.label, undefined);

  // 3. Raw fetch() rejection wrapped as code='network' with redacted secrets
  fetchHandler = async () => {
    throw new Error('socket hang up token=TOK_V19_SECRET_VALUE');
  };
  await assert.rejects(
    () => plugin.search({ query: 'fail', kind: 'tracks' }),
    (err) => err && err.code === 'network' && !err.message.includes('TOK_V19_SECRET_VALUE')
  );

  // 4. fetchOwnedPlaylist rethrows transientBusy without falling through to v1
  storage.set('hw_playlist_kinds_v1', { PL_OWN_1: 'owned' });
  let ownedV1Calls = 0;
  let ownedV4Calls = 0;
  fetchHandler = async (url) => {
    if (url.includes('/v4/service/playlist/detail/all')) {
      ownedV4Calls++;
      return jsonRes({ result: { resultCode: '990000', resultMessage: 'System error!' } });
    }
    if (url.includes('/v1/service/playlist/detail/all')) {
      ownedV1Calls++;
      return jsonRes({ result: { resultCode: '000000' }, playListInfoEx: { playListInfo: { playListID: 'PL_OWN_1', playListName: 'Mine' }, songSimpleInfos: [] } });
    }
    throw new Error('Unexpected URL: ' + url);
  };
  await assert.rejects(
    () => plugin.playlist({ id: 'PL_OWN_1' }),
    (err) => err && err.transientBusy === true && err.code === 'network'
  );
  assert.equal(ownedV4Calls, 4, '3 primary attempts + 1 alternate-host fallback');
  assert.equal(ownedV1Calls, 0, 'Must not fall through to v1 after v4 transientBusy');

  // 5. recent/playlists/similar cache dedupe + seedArtist empty fallback + deletePlaylist cleans kind map
  let recentCalls = 0;
  let playlistListCalls = 0;
  let detailCalls = 0;
  let genreFallbackHit = false;
  fetchHandler = async (url, init) => {
    if (url.includes('/recentlyplayed/query')) {
      recentCalls++;
      return jsonRes({
        result: { resultCode: '000000' },
        contentSimpleInfos: [{ contentID: 'SEED_1', contentName: 'Seed', artistName: 'RareArtist', status: '1' }]
      });
    }
    if (url.includes('/favorite/simple/all')) {
      playlistListCalls++;
      return jsonRes({
        result: { resultCode: '000000' },
        favoriteInfos: [{ playListID: 'PL_OWN_1', playListName: 'My List', contentType: 5 }]
      });
    }
    if (url.includes('/song/detail/bysongcode')) {
      detailCalls++;
      if (url.includes('songCode=SEED_1')) {
        return jsonRes({
          result: { resultCode: '000000' },
          songInfo: {
            contentID: 'SEED_1',
            contentName: 'Seed',
            contentExInfo: JSON.stringify({ associations: { similarTracks: 'SIM_1' } })
          }
        });
      }
      return jsonRes({
        result: { resultCode: '000000' },
        songInfo: { contentID: 'SIM_1', contentName: 'Similar Track', status: '1' }
      });
    }
    if (url.includes('/fuzzysearch')) {
      const body = JSON.parse(init.body || '{}');
      if (body.queryWord === 'RareArtist' && body.contentType === '1') {
        return jsonRes({ result: { resultCode: '000000' }, songSimpleInfos: [] });
      }
      if (body.queryWord === '华语热歌' && body.contentType === '4') {
        genreFallbackHit = true;
        return jsonRes({
          result: { resultCode: '000000' },
          musicListSimpleInfos: [{ musicListID: 'u.hot1', musicListName: 'Hot List' }]
        });
      }
      return jsonRes({ result: { resultCode: '000000' }, musicListSimpleInfos: [], albumSimpleInfos: [] });
    }
    if (url.includes('/musiclist/detail/bymusiclistid')) {
      return jsonRes({
        result: { resultCode: '000000' },
        musicListInfoEx: {
          musicListDetail: { musicListID: 'u.hot1', musicListName: 'Hot List' },
          songSimpleInfos: [{ contentID: 'HOT_1', contentName: 'Hot Track', status: '1' }]
        }
      });
    }
    if (url.includes('/playlist/delete')) {
      return jsonRes({ result: { resultCode: '000000' } });
    }
    throw new Error('Unexpected URL: ' + url);
  };

  await Promise.all([plugin.home(), plugin.recent(), plugin.playlists()]);
  assert.equal(recentCalls, 1, 'home() + recent() must share inflight/cache');
  assert.equal(playlistListCalls, 1, 'home() + playlists() must share inflight/cache');
  assert.equal(detailCalls, 2, 'Should fetch seed + similar track once');
  assert.equal(genreFallbackHit, true, 'Empty seedArtist track search must fall back to genre tracks');

  // Calling home() again reuses similarTracksCache, recentCache, and playlistsCache
  await plugin.home();
  assert.equal(recentCalls, 1);
  assert.equal(playlistListCalls, 1);
  assert.equal(detailCalls, 2);

  // deletePlaylist removes kind entry and invalidates playlistsCache
  await plugin.deletePlaylist({ id: 'PL_OWN_1' });
  assert.equal((storage.get('hw_playlist_kinds_v1') || {}).PL_OWN_1, undefined);
  await plugin.playlists();
  assert.equal(playlistListCalls, 2, 'playlistsCache must invalidate after deletePlaylist');

  // 6. liked({ offset: 0 }) populates likedIdSet so isLiked() needs 0 network calls
  await plugin.signOut();
  storage.set('hw_session_v1', {
    token: 'TOK_V19_SECRET_VALUE',
    snsUserID: 'UID_V19',
    expireTime: '20991231235959',
    updatedAt: Date.now()
  });
  let favCalls = 0;
  fetchHandler = async () => {
    favCalls++;
    return jsonRes({
      result: { resultCode: '000000' },
      favoriteInfos: [{ contentID: 'L_1', contentName: 'Liked 1' }]
    });
  };
  await plugin.liked({ offset: 0 });
  assert.equal(favCalls, 1);
  const warmLiked = await plugin.isLiked({ ids: ['L_1', 'L_2'] });
  assert.equal(favCalls, 1, 'isLiked must reuse liked({ offset: 0 }) snapshot');
  assert.equal(warmLiked.L_1, true);
  assert.equal(warmLiked.L_2, false);
});

test('v0.1.10: sends x-uid header on authenticated requests only, never on public search', async () => {
  resetMocks();
  await plugin.signOut();
  storage.set('hw_session_v1', {
    token: 'TOK_UID_SECRET',
    snsUserID: 'UID_HEADER_1',
    expireTime: '20991231235959',
    updatedAt: Date.now()
  });

  const seen = [];
  fetchHandler = async (url, init) => {
    seen.push({ url, headers: init.headers || {} });
    if (url.includes('/favorite/simple/all')) {
      return jsonRes({ result: { resultCode: '000000' }, favoriteInfos: [] });
    }
    if (url.includes('/fuzzysearch')) {
      return jsonRes({ result: { resultCode: '000000' }, songSimpleInfos: [] });
    }
    throw new Error('Unexpected URL: ' + url);
  };

  await plugin.liked({ offset: 0 });
  await plugin.search({ query: 'test', kind: 'tracks' });

  const authReq = seen.find((r) => r.url.includes('/favorite/simple/all'));
  const publicReq = seen.find((r) => r.url.includes('/fuzzysearch'));
  assert.ok(authReq, 'Expected authenticated favorite request');
  assert.equal(authReq.headers['x-uid'], 'UID_HEADER_1');
  assert.ok(publicReq, 'Expected public search request');
  assert.equal(publicReq.headers['x-uid'], undefined);
});

test('v0.1.10: 990000 triggers one anonymous wake then retries the authenticated request successfully', async () => {
  resetMocks();
  await plugin.signOut();
  storage.set('hw_session_v1', {
    token: 'TOK_WAKE_SECRET',
    snsUserID: 'UID_WAKE_1',
    expireTime: '20991231235959',
    updatedAt: Date.now()
  });

  let authCalls = 0;
  let wakeCalls = 0;
  let wakeBody = null;
  fetchHandler = async (url, init) => {
    const isFav = url.includes('/favorite/simple/all');
    const hasAuth = Boolean(init && init.headers && init.headers.Authorization);
    if (isFav && !hasAuth) {
      wakeCalls++;
      wakeBody = JSON.parse(init.body || '{}');
      return jsonRes({ result: { resultCode: '000000' }, favoriteInfos: [] });
    }
    if (isFav && hasAuth) {
      authCalls++;
      if (authCalls <= 3) {
        return jsonRes({ result: { resultCode: '990000', resultMessage: 'System error!' } });
      }
      return jsonRes({
        result: { resultCode: '000000' },
        favoriteInfos: [{ contentID: 'WAKE_OK_1', contentName: 'Recovered' }]
      });
    }
    throw new Error('Unexpected URL: ' + url);
  };

  const res = await plugin.liked({ offset: 0 });
  assert.equal(authCalls, 4, '3 backoff attempts on primary host, then 1 wake-triggered retry');
  assert.equal(wakeCalls, 1, 'Exactly one anonymous wake request');
  assert.equal(wakeBody.targetSnsUserID, 'UID_WAKE_1');
  assert.equal(wakeBody.limit, 1);
  assert.equal(res.tracks.length, 1);
  assert.equal(res.tracks[0].id, 'WAKE_OK_1');
});

test('v0.1.10: 990000 falls over to api-drcn.music.hicloud.com when wake cannot recover', async () => {
  resetMocks();
  await plugin.signOut();
  storage.set('hw_session_v1', {
    token: 'TOK_FALLBACK_SECRET',
    snsUserID: 'UID_FALLBACK_1',
    expireTime: '20991231235959',
    updatedAt: Date.now()
  });

  let mainCalls = 0;
  let fallbackCalls = 0;
  fetchHandler = async (url) => {
    const host = new URL(url).hostname;
    if (host === 'api-drcn.music.hicloud.com') {
      fallbackCalls++;
      return jsonRes({
        result: { resultCode: '000000' },
        favoriteInfos: [{ contentID: 'FALLBACK_OK_1', contentName: 'From Alternate Host' }]
      });
    }
    mainCalls++;
    return jsonRes({ result: { resultCode: '990000', resultMessage: 'System error!' } });
  };

  const res = await plugin.liked({ offset: 0 });
  assert.equal(mainCalls, 4, '3 primary attempts + 1 anonymous wake on the primary host');
  assert.equal(fallbackCalls, 1, 'One attempt on the alternate fronting host');
  assert.equal(res.tracks.length, 1);
  assert.equal(res.tracks[0].id, 'FALLBACK_OK_1');
});

test('v0.1.10: resolveSimilarFromTrack prefers single-call recommend/privatefm and parses listRcmInfos', async () => {
  resetMocks();
  await plugin.signOut();
  storage.set('hw_session_v1', {
    token: 'TOK_FM_SECRET',
    snsUserID: 'UID_FM_1',
    expireTime: '20991231235959',
    updatedAt: Date.now()
  });

  let privateFmCalls = 0;
  let detailCalls = 0;
  fetchHandler = async (url, init) => {
    if (url.includes('/recommend/privatefm')) {
      privateFmCalls++;
      const body = JSON.parse(init.body || '{}');
      assert.equal(body.rcmMode, '1');
      assert.equal(body.rcmScenario, '1');
      assert.equal(JSON.parse(body.refInfo).songCode, 'SEED_FM');
      return jsonRes({
        result: { resultCode: '000000' },
        listRcmInfos: [
          { songSimpleInfo: { contentID: 'FM_1', contentName: 'FM One', status: '1' } },
          { songSimpleInfo: { contentID: 'FM_2', contentName: 'FM Two', status: '1' } },
          { songSimpleInfo: { contentID: 'SEED_FM', contentName: 'Seed Duplicate', status: '1' } }
        ]
      });
    }
    if (url.includes('/song/detail/bysongcode')) {
      detailCalls++;
      return jsonRes({ result: { resultCode: '000000' }, songInfo: {} });
    }
    if (url.includes('/recentlyplayed/query')) {
      return jsonRes({
        result: { resultCode: '000000' },
        contentSimpleInfos: [
          { contentID: 'SEED_FM', contentName: 'Seed Track', artistName: 'Seed Artist', status: '1' }
        ]
      });
    }
    return jsonRes({ result: { resultCode: '000000' } });
  };

  const homeData = await plugin.home();
  const simSec = homeData.sections.find((s) => s.title === 'Similar to Your Listening');
  assert.ok(simSec, 'Expected similar tracks section from privatefm');
  assert.deepEqual(simSec.tracks.map((t) => t.id), ['FM_1', 'FM_2']);
  assert.equal(privateFmCalls, 1, 'One privatefm call replaces many song/detail calls');
  assert.equal(detailCalls, 0, 'Must not fall back to per-track detail lookups when privatefm succeeds');
});

test('v0.1.10: falls back to similarTracks detail path when privatefm is unavailable', async () => {
  resetMocks();
  await plugin.signOut();
  storage.set('hw_session_v1', {
    token: 'TOK_FM_FALLBACK',
    snsUserID: 'UID_FM_FALLBACK',
    expireTime: '20991231235959',
    updatedAt: Date.now()
  });

  let privateFmCalls = 0;
  fetchHandler = async (url) => {
    if (url.includes('/recommend/privatefm')) {
      privateFmCalls++;
      return jsonRes({ result: { resultCode: '400', resultMessage: 'Parameter is not valid' } }, 400);
    }
    if (url.includes('/recentlyplayed/query')) {
      return jsonRes({
        result: { resultCode: '000000' },
        contentSimpleInfos: [{ contentID: 'SEED_FB', contentName: 'Seed FB', artistName: 'A', status: '1' }]
      });
    }
    if (url.includes('/song/detail/bysongcode')) {
      const code = new URL(url).searchParams.get('songCode');
      if (code === 'SEED_FB') {
        return jsonRes({
          result: { resultCode: '000000' },
          songInfo: {
            contentID: 'SEED_FB',
            contentName: 'Seed FB',
            status: '1',
            contentExInfo: JSON.stringify({ associations: { similarTracks: 'SIM_FB' } })
          }
        });
      }
      return jsonRes({
        result: { resultCode: '000000' },
        songInfo: { contentID: 'SIM_FB', contentName: 'Similar FB', status: '1' }
      });
    }
    return jsonRes({ result: { resultCode: '000000' } });
  };

  const homeData = await plugin.home();
  const simSec = homeData.sections.find((s) => s.title === 'Similar to Your Listening');
  assert.ok(simSec, 'Expected similar tracks fallback section');
  assert.deepEqual(simSec.tracks.map((t) => t.id), ['SIM_FB']);
  assert.equal(privateFmCalls, 1, 'privatefm tried once before falling back');
});

test('v0.1.12: proactively refreshes expired music session via saved refresh_token without signing out', async () => {
  resetMocks();
  await plugin.signOut();
  storage.set('hw_session_v1', {
    token: 'OLD_EXPIRED_TOKEN',
    snsUserID: 'UID_AUTO_REFRESH',
    refreshToken: 'RT_VALID_1',
    expireTime: '20200101000000',
    expireMs: Date.now() - 60000,
    accountName: '隐形人 · VIP',
    accountBaseName: '隐形人',
    avatarUrl: 'https://example.com/avatar.png',
    vipPlan: 'VIP',
    isVip: true,
    updatedAt: Date.now() - 86400000
  });

  let refreshCalls = 0;
  let loginExCalls = 0;
  fetchHandler = async (url, init) => {
    if (url.includes('/oauth2/v3/token')) {
      refreshCalls++;
      const body = String(init && init.body || '');
      assert.ok(body.includes('grant_type=refresh_token'));
      assert.ok(body.includes('refresh_token=RT_VALID_1'));
      return jsonRes({
        access_token: 'NEW_OAUTH_ACCESS',
        refresh_token: 'RT_ROTATED_2',
        expires_in: 3600
      });
    }
    if (url.includes('/userinfo/loginex')) {
      loginExCalls++;
      return jsonRes({
        result: { resultCode: '000000' },
        token: 'FRESH_MUSIC_TOKEN',
        snsUserID: 'UID_AUTO_REFRESH',
        expireTime: '20991231235959'
      });
    }
    if (url.includes('/subscription/detail')) {
      return jsonRes({
        result: { resultCode: '000000' },
        domainSubInfos: [{ domainType: '1', subInfos: [{ productType: '30', productName: '超钻VIP' }] }]
      });
    }
    return jsonRes({ result: { resultCode: '000000' } });
  };

  const acc = await plugin.account();
  assert.ok(acc, 'account() should seamlessly refresh and stay signed in');
  assert.equal(acc.id, 'UID_AUTO_REFRESH');
  assert.equal(acc.name, '隐形人 · 超钻VIP');
  assert.equal(acc.imageUrl, 'https://example.com/avatar.png');
  assert.equal(refreshCalls, 1);
  assert.equal(loginExCalls, 1);
  const stored = storage.get('hw_session_v1');
  assert.equal(stored.token, 'FRESH_MUSIC_TOKEN');
  assert.equal(stored.refreshToken, 'RT_ROTATED_2');
});

test('v0.1.12: retries 401 auth error transparently via refresh_token and preserves session on transient network failure', async () => {
  resetMocks();
  await plugin.signOut();
  storage.set('hw_session_v1', {
    token: 'STALE_SERVER_TOKEN',
    snsUserID: 'UID_401_RETRY',
    refreshToken: 'RT_FOR_401',
    expireTime: '20991231235959',
    accountName: 'Tester',
    accountBaseName: 'Tester',
    updatedAt: Date.now()
  });

  let recentAttempts = 0;
  let refreshCalls = 0;
  fetchHandler = async (url) => {
    if (url.includes('/oauth2/v3/token')) {
      refreshCalls++;
      return jsonRes({
        access_token: 'NEW_ACCESS_401',
        expires_in: 3600
      });
    }
    if (url.includes('/userinfo/loginex')) {
      return jsonRes({
        result: { resultCode: '000000' },
        token: 'NEW_MUSIC_TOKEN_401',
        snsUserID: 'UID_401_RETRY',
        expireTime: '20991231235959'
      });
    }
    if (url.includes('/subscription/detail')) {
      return jsonRes({ result: { resultCode: '000000' }, domainSubInfos: [] });
    }
    if (url.includes('/recentlyplayed/query')) {
      recentAttempts++;
      if (recentAttempts === 1) {
        return jsonRes({ result: { resultCode: '401', resultMessage: 'token expired' } }, 401);
      }
      return jsonRes({
        result: { resultCode: '000000' },
        contentSimpleInfos: [{ contentID: 'SONG_401', contentName: 'Refreshed Song', artistName: 'Artist', status: '1' }]
      });
    }
    return jsonRes({ result: { resultCode: '000000' } });
  };

  const recentTracks = await plugin.recent();
  assert.equal(refreshCalls, 1);
  assert.equal(recentAttempts, 2);
  assert.equal(recentTracks.length, 1);
  assert.equal(recentTracks[0].id, 'SONG_401');
  // Original refreshToken preserved when OAuth response didn't rotate it
  assert.equal(storage.get('hw_session_v1').refreshToken, 'RT_FOR_401');

  // Now simulate network outage during refresh — session MUST NOT be wiped
  storage.set('hw_session_v1', {
    token: 'EXPIRED_OFFLINE',
    snsUserID: 'UID_OFFLINE',
    refreshToken: 'RT_KEEP_OFFLINE',
    expireMs: Date.now() - 10000,
    accountName: 'Offline User',
    accountBaseName: 'Offline User',
    updatedAt: Date.now() - 100000
  });
  fetchHandler = async () => {
    throw new Error('ECONNRESET');
  };
  const offlineAcc = await plugin.account();
  assert.ok(offlineAcc, 'Offline transient refresh failure must not sign out the user');
  assert.equal(offlineAcc.id, 'UID_OFFLINE');
  assert.equal(storage.get('hw_session_v1').refreshToken, 'RT_KEEP_OFFLINE');
});

test('v0.1.12: concurrent account()+home() triggers single-flight refresh and preserves rotated refresh_token and caches', async () => {
  resetMocks();
  await plugin.signOut();
  storage.set('hw_session_v1', {
    token: 'OLD_CONCURRENT_TOKEN',
    snsUserID: 'UID_CONCURRENT',
    refreshToken: 'RT_CONC_1',
    expireTime: '20200101000000',
    expireMs: Date.now() - 60000,
    accountName: '并发用户 · 超级音乐会员',
    accountBaseName: '并发用户',
    vipPlan: '超级音乐会员',
    isVip: true,
    updatedAt: Date.now() - 86400000
  });

  let refreshCalls = 0;
  let recentCalls = 0;
  fetchHandler = async (url, init) => {
    if (url.includes('/oauth2/v3/token')) {
      refreshCalls++;
      // Delay slightly so account() + home() (recent + playlists) definitely overlap
      await new Promise((r) => setTimeout(r, 30));
      const body = String(init && init.body || '');
      assert.ok(body.includes('refresh_token=RT_CONC_1'));
      return jsonRes({
        access_token: 'NEW_CONC_ACCESS',
        refresh_token: 'RT_CONC_2',
        expires_in: 3600
      });
    }
    if (url.includes('/userinfo/loginex')) {
      return jsonRes({
        result: { resultCode: '000000' },
        token: 'NEW_CONC_MUSIC_TOKEN',
        snsUserID: 'UID_CONCURRENT',
        expireTime: '20991231235959'
      });
    }
    if (url.includes('/subscription/detail')) {
      // Simulate transient failure on VIP endpoint: existing VIP badge must be preserved
      return jsonRes({ result: { resultCode: '990000', resultMessage: 'busy' } }, 200);
    }
    if (url.includes('/recentlyplayed/query')) {
      recentCalls++;
      return jsonRes({
        result: { resultCode: '000000' },
        contentSimpleInfos: [{ contentID: 'SONG_CONC', contentName: 'Concurrent Song', artistName: 'Artist', status: '1' }]
      });
    }
    if (url.includes('/favorite/simple/all') || url.includes('/myplaylist/query') || url.includes('/discover/')) {
      return jsonRes({ result: { resultCode: '000000' }, contentSimpleInfos: [], playlists: [], playlistSimpleInfos: [] });
    }
    return jsonRes({ result: { resultCode: '000000' } });
  };

  const [acc, home] = await Promise.all([plugin.account(), plugin.home()]);
  assert.equal(refreshCalls, 1, 'concurrent calls must share one single-flight refresh');
  assert.ok(acc);
  assert.equal(acc.id, 'UID_CONCURRENT');
  assert.equal(acc.name, '并发用户 · 超级音乐会员', 'VIP badge preserved when /subscription/detail fails transiently');
  assert.ok(home && Array.isArray(home.sections));
  assert.equal(storage.get('hw_session_v1').refreshToken, 'RT_CONC_2');

  // Calling recent() right after refresh must reuse cache for the same snsUserID
  const cachedRecent = await plugin.recent();
  assert.equal(cachedRecent.length, 1);
  assert.equal(recentCalls, 1, 'cache must not be invalidated by token change for same user');
});

test('v0.1.12: rotated refresh_token persists across transient loginex failure, cooldown throttles 503, invalid_grant wipes, and 401 retry terminates', async () => {
  resetMocks();
  await plugin.signOut();

  // Case A: OAuth rotates RT_A1 -> RT_A2, then loginex fails with 503.
  // RT_A2 must already be saved so a subsequent retry sends RT_A2 (not consumed RT_A1).
  storage.set('hw_session_v1', {
    token: 'OLD_TOKEN_A',
    snsUserID: 'UID_ROTATE_FAIL',
    refreshToken: 'RT_A1',
    expireMs: Date.now() - 60000,
    accountName: 'RotateUser',
    accountBaseName: 'RotateUser',
    updatedAt: Date.now() - 100000
  });
  const seenRefreshTokens = [];
  let failLoginEx = true;
  fetchHandler = async (url, init) => {
    if (url.includes('/oauth2/v3/token')) {
      const body = String(init && init.body || '');
      const m = body.match(/refresh_token=([^&]+)/);
      if (m) seenRefreshTokens.push(decodeURIComponent(m[1]));
      return jsonRes({
        access_token: 'ACCESS_A',
        refresh_token: seenRefreshTokens.length === 1 ? 'RT_A2' : 'RT_A3',
        expires_in: 3600
      });
    }
    if (url.includes('/userinfo/loginex')) {
      if (failLoginEx) {
        return jsonRes({ result: { resultCode: '990000', resultMessage: 'temp error' } }, 503);
      }
      return jsonRes({
        result: { resultCode: '000000' },
        token: 'TOKEN_A_RECOVERED',
        snsUserID: 'UID_ROTATE_FAIL',
        expireTime: '20991231235959'
      });
    }
    if (url.includes('/subscription/detail')) {
      return jsonRes({ result: { resultCode: '000000' }, domainSubInfos: [] });
    }
    return jsonRes({ result: { resultCode: '000000' } });
  };

  // First call fails on loginex (all retries) -> transient error, RT_A2 already persisted, cooldown armed
  await assert.rejects(() => plugin.recent(), (err) => err && err.code === 'network');
  assert.equal(storage.get('hw_session_v1').refreshToken, 'RT_A2', 'rotated RT_A2 persisted before loginex');
  assert.deepEqual(seenRefreshTokens, ['RT_A1']);

  // Second call within cooldown MUST NOT hammer /oauth2/v3/token, and throws transient network (not signIn)
  await assert.rejects(() => plugin.recent(), (err) => err && err.code === 'network');
  assert.deepEqual(seenRefreshTokens, ['RT_A1'], 'cooldown throttles repeat refresh attempts on expired session');
  failLoginEx = false;

  // Case B: OAuth 503 transient failure honors cooldown & preserves session; terminal invalid_grant wipes session
  await plugin.signOut();
  storage.set('hw_session_v1', {
    token: 'OLD_TOKEN_B',
    snsUserID: 'UID_TERM',
    refreshToken: 'RT_TERM',
    expireMs: Date.now() - 60000,
    accountName: 'TermUser',
    accountBaseName: 'TermUser',
    updatedAt: Date.now() - 100000
  });
  let oauthCallsB = 0;
  fetchHandler = async (url) => {
    if (url.includes('/oauth2/v3/token')) {
      oauthCallsB++;
      return jsonRes({ error: 'temporarily_unavailable' }, 503);
    }
    return jsonRes({ result: { resultCode: '000000' } });
  };
  await assert.rejects(() => plugin.recent(), (err) => err && err.code === 'network');
  await assert.rejects(() => plugin.recent(), (err) => err && err.code === 'network');
  assert.equal(oauthCallsB, 1, '503 refresh failure honors REFRESH_FAIL_COOLDOWN_MS');
  assert.equal(storage.get('hw_session_v1').refreshToken, 'RT_TERM');

  // Clear cooldown via signOut & re-seed to test terminal invalid_grant
  await plugin.signOut();
  storage.set('hw_session_v1', {
    token: 'OLD_TOKEN_REVOKED',
    snsUserID: 'UID_REVOKED',
    refreshToken: 'RT_REVOKED',
    expireMs: Date.now() - 60000,
    accountName: 'RevokedUser',
    accountBaseName: 'RevokedUser',
    updatedAt: Date.now() - 100000
  });
  fetchHandler = async (url) => {
    if (url.includes('/oauth2/v3/token')) {
      return jsonRes({ error: 'invalid_grant', error_description: 'refresh token expired' }, 400);
    }
    return jsonRes({ result: { resultCode: '000000' } });
  };
  await assert.rejects(() => plugin.recent(), (err) => err && err.code === 'signIn');
  assert.equal(storage.get('hw_session_v1'), undefined, 'terminal invalid_grant wipes stored session');

  // Case C: 401 retry loop terminates cleanly when retried call STILL returns 401
  await plugin.signOut();
  storage.set('hw_session_v1', {
    token: 'BAD_MUSIC_TOKEN',
    snsUserID: 'UID_401_LOOP',
    refreshToken: 'RT_LOOP',
    expireTime: '20991231235959',
    accountName: 'LoopUser',
    accountBaseName: 'LoopUser',
    updatedAt: Date.now()
  });
  let loopRecentCalls = 0;
  let loopRefreshCalls = 0;
  fetchHandler = async (url) => {
    if (url.includes('/oauth2/v3/token')) {
      loopRefreshCalls++;
      return jsonRes({ access_token: 'ACCESS_LOOP', expires_in: 3600 });
    }
    if (url.includes('/userinfo/loginex')) {
      return jsonRes({
        result: { resultCode: '000000' },
        token: 'NEW_BAD_MUSIC_TOKEN',
        snsUserID: 'UID_401_LOOP',
        expireTime: '20991231235959'
      });
    }
    if (url.includes('/subscription/detail')) {
      return jsonRes({ result: { resultCode: '000000' }, domainSubInfos: [] });
    }
    if (url.includes('/recentlyplayed/query')) {
      loopRecentCalls++;
      return jsonRes({ result: { resultCode: '401', resultMessage: 'still unauthorized' } }, 401);
    }
    return jsonRes({ result: { resultCode: '000000' } });
  };
  await assert.rejects(() => plugin.recent(), (err) => err && err.code === 'signIn');
  assert.equal(loopRefreshCalls, 1, '401 must only trigger one refresh retry');
  assert.equal(loopRecentCalls, 2, '401 must terminate after single retry without looping');
});
