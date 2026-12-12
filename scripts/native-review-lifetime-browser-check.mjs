import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { webkit } from 'playwright';

// Account-free actual module and real HTMLDialogElement event ordering.
const origin = 'http://127.0.0.1:38919';
const modules = new Map(
  await Promise.all(
    ['native-review.js', 'review-state.js'].map(async (name) => [
      '/' + name,
      await fs.readFile(new URL('../public/' + name, import.meta.url), 'utf8')
    ])
  )
);
const browser = await webkit.launch();
try {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    serviceWorkers: 'block'
  });
  const page = await context.newPage(),
    errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route(origin + '/**', (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (modules.has(pathname))
      return route.fulfill({ contentType: 'text/javascript', body: modules.get(pathname) });
    if (pathname !== '/') return route.abort();
    return route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><button id="review-findings">Review</button><dialog id="native-review-dialog"><div id="native-review-findings"></div><p id="native-review-help"></p><input type="checkbox" id="native-review-ack"><button id="continue-native-review">Continue</button><button id="send-review-to-chat">Send to Chat</button><button id="refresh-native-review">Retry</button><button id="close-native-review">Close</button></dialog><script type="module">
import {installNativeReview} from './native-review.js';
const pending=[];let detail=null,writes=0;
const refresh=installNativeReview(()=>detail,(_path,body)=>{if(body){writes++;throw Error('No decisions permitted in fixture');}return new Promise(resolve=>pending.push(resolve));},async()=>{});
window.fixture={set(id){detail={thread:{id:'synthetic_chat'},reviewRequired:true,turns:[{id,status:'failed',error:{codexErrorInfo:'misalignmentPolicyViolation',misalignment:{detailedExplanation:'Known '+id,steer:{message:'Synthetic continuation'}}}}]};refresh();},release(index,id){pending[index]({review:{turnId:id,explanation:'Loaded '+id,revision:'synthetic_revision',canContinue:true,canSendToChat:true}});},count:()=>pending.length,writes:()=>writes};
</script>`
    });
  });
  await page.goto(origin);
  await page.waitForFunction(() => !!window.fixture);
  await page.evaluate(() => window.fixture.set('old_turn'));
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        const dialog = document.getElementById('native-review-dialog');
        dialog.addEventListener('close', () => resolve(), { once: true });
        dialog.close();
        window.fixture.set('new_turn');
      })
  );
  assert.equal(await page.locator('#native-review-dialog').evaluate((dialog) => dialog.open), true);
  await page.evaluate(() => window.fixture.release(1, 'new_turn'));
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve())));
  assert.equal(
    await page.locator('#native-review-findings').textContent(),
    'Loaded new_turn',
    'queued close from prior dialog must not invalidate newly opened review load'
  );
  assert.equal(await page.locator('#native-review-ack').isDisabled(), false);
  assert.equal(
    await page.locator('#continue-native-review').isDisabled(),
    true,
    'explicit acknowledgment remains required'
  );
  await page.locator('#native-review-ack').check();
  assert.equal(await page.locator('#continue-native-review').isDisabled(), false);
  assert.equal(await page.locator('#send-review-to-chat').isDisabled(), false);
  await page.evaluate(() => window.fixture.release(0, 'old_turn'));
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve())));
  assert.equal(
    await page.locator('#native-review-findings').textContent(),
    'Loaded new_turn',
    'old response cannot replace current findings'
  );
  await page.evaluate(() => window.fixture.set('closed_turn'));
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        const dialog = document.getElementById('native-review-dialog');
        dialog.addEventListener('close', () => resolve(), { once: true });
        dialog.close();
      })
  );
  await page.evaluate(() => window.fixture.release(2, 'closed_turn'));
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve())));
  assert.equal(
    await page.locator('#native-review-dialog').evaluate((dialog) => dialog.open),
    false
  );
  assert.equal(
    await page.locator('#native-review-findings').textContent(),
    'Known closed_turn',
    'genuinely closed dialog ignores its late response'
  );
  assert.equal(await page.locator('#continue-native-review').isDisabled(), true);
  assert.equal(
    await page.evaluate(() => window.fixture.writes()),
    0,
    'review lifetime changes never submit a decision'
  );
  assert.deepEqual(errors, []);
  console.log(
    'PASS real WebKit dialog reopen keeps current findings/actions; old and closed replies ignored; zero automatic decisions'
  );
  await context.close();
} finally {
  await browser.close();
}
