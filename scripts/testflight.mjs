#!/usr/bin/env node
// testflight.mjs — the App Store Connect calls the TestFlight workflow makes.
//
//   testflight.mjs next-build <bundle-id>
//       Prints the newest build number on the app record plus one.
//
//   testflight.mjs release <bundle-id> <build> [--notes TEXT]
//       Waits for the uploaded build to finish processing, then does what TestFlight
//       leaves undone. Each step below is off unless its variable is set.
//
// Credentials come from ASC_KEY_ID, ASC_ISSUER_ID and ASC_KEY_PATH. Nothing secret is read
// from or written to the repo. No dependencies: Node's own crypto signs the token.
//
//   EXPORT_COMPLIANCE_EXEMPT=true
//       Answers the build's export compliance question with "no non-exempt encryption".
//       `Info.plist` carries no answer on purpose, so App Store Connect asks on every
//       build and holds the build back from every tester until someone answers. This
//       variable is that answer, given by whoever sets it.
//   TESTFLIGHT_EXTERNAL_GROUPS="Name, Other Name"
//       Adds the build to those groups, writes --notes as What to Test, and submits the
//       build for Beta App Review when App Store Connect says it is ready for that.
//       An internal group takes every build by itself and needs none of this.
//
// `release` also writes its outcome to GITHUB_STEP_SUMMARY when that is set, so the run's
// summary says where the build stands and which step, if any, is left to do by hand.
import { createSign } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.error(...a);

function summary(text) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
}

// Logs a line and adds it to the summary as a list item.
function report(line) {
  log(line);
  summary(`- ${line}`);
}

function token() {
  const { ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_PATH } = process.env;
  if (!ASC_KEY_ID || !ASC_ISSUER_ID || !ASC_KEY_PATH) {
    throw new Error('ASC_KEY_ID, ASC_ISSUER_ID and ASC_KEY_PATH must be set');
  }
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'ES256', kid: ASC_KEY_ID, typ: 'JWT' });
  const body = b64({ iss: ASC_ISSUER_ID, iat: now, exp: now + 900, aud: 'appstoreconnect-v1' });
  const signer = createSign('SHA256');
  signer.update(`${head}.${body}`);
  const sig = signer
    .sign({ key: readFileSync(ASC_KEY_PATH, 'utf8'), dsaEncoding: 'ieee-p1363' })
    .toString('base64url');
  return `${head}.${body}.${sig}`;
}

// A token lasts 15 minutes and the wait for processing can outlast it, so each call signs
// its own.
async function api(method, path, body, attempt = 1) {
  const res = await fetch(`https://api.appstoreconnect.apple.com${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token()}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  if (!res.ok) {
    if ((res.status >= 500 || res.status === 429) && attempt < 5) {
      await sleep(1000 * 2 ** (attempt - 1));
      return api(method, path, body, attempt + 1);
    }
    throw Object.assign(new Error(`${method} ${path} → ${res.status}\n${text}`), { status: res.status });
  }
  return text ? JSON.parse(text) : null;
}

// A build that just read VALID can still answer 404 "no resource of type 'builds'" on the calls
// that take its id, while App Store Connect catches up. Retries only that 404, 80 times 15 s
// apart (20 minutes), then fails as before. Every other error fails at once. The window is 20
// minutes because the first build of a new marketing version (build 14 of 2.0.5, build 20 of
// 2.0.6) got the 404 for more than 5 minutes after VALID, and later builds got it 0 times.
const KNOWN_BUILD_RETRIES = 80;
async function whenBuildKnown(what, call) {
  for (let retry = 1; ; retry++) {
    try {
      return await call();
    } catch (error) {
      if (error.status !== 404 || !/no resource of type 'builds'/.test(error.message) || retry > KNOWN_BUILD_RETRIES) {
        throw error;
      }
      log(`${what}: 404, App Store Connect does not know the build yet. Retry ${retry} of ${KNOWN_BUILD_RETRIES} in 15 s.`);
      await sleep(15_000);
    }
  }
}

// Listed and matched here, because `filter[bundleId]` is not reliable on every account.
async function findApp(bundleId) {
  const apps = await api('GET', '/v1/apps?limit=200&fields[apps]=bundleId');
  const app = apps.data.find((a) => a.attributes.bundleId === bundleId);
  if (!app) throw new Error(`no app record for ${bundleId}`);
  return app.id;
}

async function builds(appId) {
  const res = await api(
    'GET',
    `/v1/builds?filter[app]=${appId}&sort=-uploadedDate&limit=200` +
      '&fields[builds]=version,processingState,usesNonExemptEncryption',
  );
  return res.data;
}

async function nextBuild(bundleId) {
  const all = await builds(await findApp(bundleId));
  const numbers = all.map((b) => Number(b.attributes.version));
  if (numbers.some((n) => !Number.isInteger(n))) {
    throw new Error(`a build number on the record is not an integer: ${all.map((b) => b.attributes.version)}`);
  }
  console.log(Math.max(0, ...numbers) + 1);
}

async function waitForValid(appId, number) {
  // 40 polls, 30 s apart.
  for (let i = 0; i < 40; i++) {
    const build = (await builds(appId)).find((b) => b.attributes.version === number);
    const state = build?.attributes.processingState ?? 'ABSENT';
    log(`build ${number}: ${state}`);
    if (state === 'VALID') return build;
    if (state !== 'ABSENT' && state !== 'PROCESSING') {
      throw new Error(`build ${number} is ${state}. Uploading the same archive again will not fix it.`);
    }
    await sleep(30_000);
  }
  throw new Error(`build ${number} did not reach VALID in 20 minutes. Do not upload it again.`);
}

async function answerCompliance(build) {
  if (build.attributes.usesNonExemptEncryption !== null) {
    report(`export compliance: already answered (${build.attributes.usesNonExemptEncryption})`);
    return;
  }
  if (process.env.EXPORT_COMPLIANCE_EXEMPT !== 'true') {
    report('export compliance: NOT answered. No tester gets this build until it is. ' +
      'Manual step: answer it in App Store Connect.');
    return;
  }
  await api('PATCH', `/v1/builds/${build.id}`, {
    data: { type: 'builds', id: build.id, attributes: { usesNonExemptEncryption: false } },
  });
  report('export compliance: answered, no non-exempt encryption');
}

async function writeNotes(build, notes) {
  const existing = await api('GET', `/v1/builds/${build.id}/betaBuildLocalizations`);
  const en = existing.data.find((l) => l.attributes.locale === 'en-US');
  if (en) {
    await api('PATCH', `/v1/betaBuildLocalizations/${en.id}`, {
      data: { type: 'betaBuildLocalizations', id: en.id, attributes: { whatsNew: notes } },
    });
  } else {
    await api('POST', '/v1/betaBuildLocalizations', {
      data: {
        type: 'betaBuildLocalizations',
        attributes: { locale: 'en-US', whatsNew: notes },
        relationships: { build: { data: { type: 'builds', id: build.id } } },
      },
    });
  }
  log('What to Test: written');
}

async function distributeExternally(appId, build, notes) {
  const wanted = (process.env.TESTFLIGHT_EXTERNAL_GROUPS ?? '')
    .split(',').map((s) => s.trim()).filter(Boolean);
  if (wanted.length === 0) {
    report('external groups: none named, internal testers only. Manual step: add the build to ' +
      'the public group in App Store Connect, or set TESTFLIGHT_EXTERNAL_GROUPS.');
    return;
  }
  const groups = (await api('GET', `/v1/betaGroups?filter[app]=${appId}&limit=200&fields[betaGroups]=name`)).data;
  const missing = wanted.filter((name) => !groups.some((g) => g.attributes.name === name));
  if (missing.length) throw new Error(`no TestFlight group named: ${missing.join(', ')}`);

  if (notes) await writeNotes(build, notes);
  for (const name of wanted) {
    const group = groups.find((g) => g.attributes.name === name);
    await whenBuildKnown(`group "${name}"`, () => api('POST', `/v1/betaGroups/${group.id}/relationships/builds`, {
      data: [{ type: 'builds', id: build.id }],
    }));
    report(`group "${name}": holds build ${build.attributes.version}`);
  }

  const detail = await whenBuildKnown('build beta detail', () => api('GET', `/v1/builds/${build.id}/buildBetaDetail`));
  const state = detail.data.attributes.externalBuildState;
  if (state !== 'READY_FOR_BETA_SUBMISSION') {
    report(`Beta App Review: not submitted, externalBuildState is ${state}` + reviewNext(state));
    return;
  }
  try {
    await whenBuildKnown('Beta App Review', () => api('POST', '/v1/betaAppReviewSubmissions', {
      data: {
        type: 'betaAppReviewSubmissions',
        relationships: { build: { data: { type: 'builds', id: build.id } } },
      },
    }));
  } catch (error) {
    // Two merges in quick succession leave the first build in review when the second asks.
    // The build is uploaded and in its group, so this is a state to report, not a failure.
    if (error.status !== 422 || !error.message.includes('ENTITY_UNPROCESSABLE.ANOTHER_BUILD_IN_REVIEW')) {
      throw error;
    }
    report('Beta App Review: not submitted, another build of this version is in review. ' +
      'Manual step: submit this build for Beta App Review after that review completes.');
    return;
  }
  report('Beta App Review: submitted');
}

// What an externalBuildState other than READY_FOR_BETA_SUBMISSION leaves to do.
function reviewNext(state) {
  if (['BETA_APPROVED', 'READY_FOR_BETA_TESTING', 'IN_BETA_TESTING'].includes(state)) {
    return '. Already approved, nothing to do.';
  }
  if (['WAITING_FOR_BETA_REVIEW', 'IN_BETA_REVIEW'].includes(state)) {
    return '. Already submitted, waiting on Apple.';
  }
  return '. Manual step: resolve that state in App Store Connect, then submit the build for Beta App Review.';
}

async function release(bundleId, number, notes) {
  summary(`### Release to testers: build ${number}`);
  const appId = await findApp(bundleId);
  const build = await waitForValid(appId, number);
  await answerCompliance(build);
  await distributeExternally(appId, build, notes);
}

const [command, bundleId, ...rest] = process.argv.slice(2);
try {
  if (command === 'next-build' && bundleId) {
    await nextBuild(bundleId);
  } else if (command === 'release' && bundleId && rest[0]) {
    const at = rest.indexOf('--notes');
    await release(bundleId, rest[0], at === -1 ? '' : (rest[at + 1] ?? ''));
  } else {
    log('usage: testflight.mjs next-build <bundle-id>\n       testflight.mjs release <bundle-id> <build> [--notes TEXT]');
    process.exit(2);
  }
} catch (error) {
  log(`error: ${error.message}`);
  if (command === 'release') {
    summary('- **Failed.** The build is uploaded. Manual step: finish what is not listed above ' +
      'in App Store Connect, and do not upload this build again.\n\n```\n' + error.message + '\n```');
  }
  process.exit(1);
}
