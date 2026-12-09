import assert from 'node:assert/strict';
import { after, afterEach, beforeEach, test } from 'node:test';
import { Window } from 'happy-dom';
import { domWindow } from './support.mts';

// The phone's edge swipe: its decisions as pure functions, then the hook on a real React root with
// happy-dom pointer events. The gesture's look and its feel on a device are in the fixture run.
const window = domWindow(new Window({ url: 'http://edge-swipe.test', width: 390, height: 844, settings: { device: { prefersReducedMotion: 'reduce' } } }));
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'Event', 'PointerEvent', 'MouseEvent', 'requestAnimationFrame', 'cancelAnimationFrame']) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { createElement: h, act, useRef } = await import('react');
const { createRoot } = await import('react-dom/client');
const { COMMIT_FRACTION, EDGE_ZONE, FLICK_VELOCITY, LOCK_DISTANCE, inBackSwipeZone, lockSwipe, swipeCommits, swipeProgress, swipeVelocity, useEdgeSwipe } = await import('../src/lib/useEdgeSwipe.ts');

const both = { back: true, forward: true };

test('a touch decides between a swipe and a scroll once it has moved', () => {
  assert.equal(lockSwipe(LOCK_DISTANCE - 1, 0, both), null, 'too short to tell');
  assert.equal(lockSwipe(14, 3, both), 'back');
  assert.equal(lockSwipe(-14, 3, both), 'forward');
  assert.equal(lockSwipe(10, 12, both), 'none', 'more down than across is a scroll');
  assert.equal(lockSwipe(14, 3, { back: false, forward: true }), 'none', 'rightwards with no Back is nothing');
  assert.equal(lockSwipe(-14, 3, { back: true, forward: false }), 'none', 'leftwards with nothing ahead is nothing');
});

test('progress follows the finger and stays within the screen', () => {
  assert.equal(swipeProgress('back', 195, 390), 0.5);
  assert.equal(swipeProgress('forward', -97.5, 390), 0.25);
  assert.equal(swipeProgress('back', -40, 390), 0);
  assert.equal(swipeProgress('back', 900, 390), 1);
  assert.equal(swipeProgress('back', 100, 0), 0, 'a shell with no width');
});

test('velocity reads the last ~100ms in the swipe direction', () => {
  const samples = [{ x: 0, t: 0 }, { x: 10, t: 50 }, { x: 40, t: 150 }, { x: 100, t: 200 }];
  // Only the samples within 100ms of the last count: (100 - 40) / 50.
  assert.equal(swipeVelocity('back', samples), 1.2);
  assert.equal(swipeVelocity('forward', samples), -1.2);
  assert.equal(swipeVelocity('back', []), 0);
  assert.equal(swipeVelocity('back', [{ x: 5, t: 10 }]), 0);
});

test('a release completes past the threshold or on a flick, never on a flick back', () => {
  assert.equal(swipeCommits(COMMIT_FRACTION, 0), true);
  assert.equal(swipeCommits(COMMIT_FRACTION - 0.01, 0), false);
  assert.equal(swipeCommits(0.1, FLICK_VELOCITY), true, 'a short flick');
  assert.equal(swipeCommits(0, FLICK_VELOCITY), false, 'a flick that never moved the screen');
  assert.equal(swipeCommits(0.9, -FLICK_VELOCITY), false, 'flicked back from far along');
});

// The hook, on a shell 390px wide with a message, a sideways scroller and a range input in it.
let host: HTMLElement, root, gone: string[], forwarded: number;
let options: { route: string; back: boolean; forward: boolean };
function Shell(props: typeof options) {
  const shell = useRef<HTMLDivElement>(null);
  useEdgeSwipe(shell, {
    route: props.route,
    back: props.back ? { underlay: () => 'list', go: () => gone.push(props.route) } : null,
    forward: props.forward ? { go: () => { forwarded++; } } : null,
  });
  return h('div', { ref: shell, id: 'shell' },
    h('p', { id: 'message' }, 'Hello'),
    h('div', { id: 'wide', style: { overflowX: 'auto' } }, h('pre', { id: 'code' }, 'const x = 1;')),
    h('input', { id: 'slider', type: 'range' }));
}
const shell = () => document.getElementById('shell')!;
const show = (next: Partial<typeof options> = {}) => act(async () => { options = { ...options, ...next }; root.render(h(Shell, options)); });
const settle = () => act(() => new Promise(resolve => setTimeout(resolve, 20)));

let pointer = 1, clock = 0;
/** A pointer event 100ms after the last: an unhurried finger, so only distance decides. */
function fire(type: string, target: Element, x: number, y: number, extra: PointerEventInit = {}) {
  const event = new PointerEvent(type, { bubbles: true, cancelable: true, pointerType: 'touch', isPrimary: true, pointerId: pointer, clientX: x, clientY: y, ...extra });
  Object.defineProperty(event, 'timeStamp', { value: clock += 100 });
  target.dispatchEvent(event);
}
/** A one-finger drag along `xs` (at y 200), released at the last point. */
async function drag(target: Element, xs: number[], { dy = 0 } = {}) {
  pointer++;
  await act(async () => {
    fire('pointerdown', target, xs[0], 200);
    xs.slice(1).forEach((x, index) => fire('pointermove', target, x, 200 + dy * (index + 1)));
  });
  await act(() => new Promise(requestAnimationFrame));
  const mid = { swipe: shell().dataset.edgeSwipe, underlay: shell().dataset.edgeUnderlay, offset: shell().style.getPropertyValue('--edge-offset') };
  await act(async () => { fire('pointerup', target, xs.at(-1)!, 200); });
  await settle();
  return mid;
}

beforeEach(async () => {
  gone = []; forwarded = 0;
  options = { route: 'chat alpha', back: true, forward: false };
  host = document.createElement('main');
  document.body.append(host);
  root = createRoot(host);
  await show();
  Object.defineProperty(shell(), 'clientWidth', { configurable: true, value: 390 });
  const wide = document.getElementById('wide')!;
  Object.defineProperty(wide, 'clientWidth', { configurable: true, value: 300 });
  Object.defineProperty(wide, 'scrollWidth', { configurable: true, value: 800 });
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.querySelectorAll('[aria-modal]').forEach(node => node.remove());
});
after(() => window.happyDOM.close());

test('a swipe from the edge moves the screen with the finger over the list, and goes back past a third', async () => {
  const mid = await drag(document.getElementById('message')!, [8, 30, 120, 200]);
  assert.deepEqual(mid, { swipe: 'back', underlay: 'list', offset: '192px' }, 'tracks the finger, the list beneath');
  assert.deepEqual(gone, ['chat alpha']);
  // The next screen arrives with the shell drawn as normal.
  await show({ route: 'list', back: false, forward: true });
  assert.equal(shell().dataset.edgeSwipe, undefined);
  assert.equal(shell().style.getPropertyValue('--edge-offset'), '');
});

test('a short swipe returns to its place without going back', async () => {
  await drag(document.getElementById('message')!, [8, 30, 60]);
  assert.deepEqual(gone, []);
  assert.equal(shell().dataset.edgeSwipe, undefined);
});

test('only the edge zone starts a back swipe, and a vertical drag stays a scroll', async () => {
  const message = document.getElementById('message')!;
  assert.equal((await drag(message, [EDGE_ZONE + 2, 80, 250])).swipe, undefined, 'outside the edge zone');
  assert.equal((await drag(message, [8, 12, 16, 20], { dy: 30 })).swipe, undefined, 'a vertical drag');
  assert.deepEqual(gone, []);
});

test('a swipe is left alone over an open sheet, a sideways scroller, a range input or a mouse', async () => {
  const sheet = document.createElement('div');
  sheet.setAttribute('aria-modal', 'true');
  document.body.append(sheet);
  assert.equal((await drag(document.getElementById('message')!, [8, 100, 250])).swipe, undefined, 'a sheet is open');
  sheet.remove();
  // The side-chat sheet is a non-modal dialog; a page card is a <dialog> opened with showModal().
  const side = document.createElement('aside');
  side.setAttribute('role', 'dialog');
  document.body.append(side);
  assert.equal((await drag(document.getElementById('message')!, [8, 100, 250])).swipe, undefined, 'a side sheet is open');
  side.remove();
  const card = document.createElement('dialog');
  card.setAttribute('open', '');
  document.body.append(card);
  assert.equal((await drag(document.getElementById('message')!, [8, 100, 250])).swipe, undefined, 'a page card is open');
  card.remove();
  assert.equal((await drag(document.getElementById('code')!, [8, 100, 250])).swipe, undefined, 'code scrolls sideways');
  assert.equal((await drag(document.getElementById('slider')!, [8, 100, 250])).swipe, undefined, 'a range input');
  pointer++;
  await act(async () => { const m = document.getElementById('message')!; fire('pointerdown', m, 8, 200, { pointerType: 'mouse' }); fire('pointermove', m, 200, 200, { pointerType: 'mouse' }); fire('pointerup', m, 200, 200, { pointerType: 'mouse' }); });
  await settle();
  assert.equal(shell().dataset.edgeSwipe, undefined, 'a mouse drag');
  assert.deepEqual(gone, []);
});

test("a swipe's own release never taps what is under it, and the next touch's tap goes through", async () => {
  const message = document.getElementById('message')!;
  let clicks = 0;
  message.addEventListener('click', () => clicks++);
  // A browser sends the click that ends a drag right after its pointerup. Sending it in the same step keeps the
  // test inside the 300ms guard even on a loaded machine (a settle first could outlast it, and did on CI).
  pointer++;
  await act(async () => { fire('pointerdown', message, 8, 200); fire('pointermove', message, 30, 200); fire('pointermove', message, 60, 200); });
  await act(() => new Promise(requestAnimationFrame));
  await act(async () => { fire('pointerup', message, 60, 200); message.click(); });
  await settle();
  assert.equal(clicks, 0, "the click that ends the drag");
  pointer++;
  await act(async () => { fire('pointerdown', message, 200, 200); fire('pointerup', message, 200, 200); message.click(); });
  assert.equal(clicks, 1, 'a deliberate tap right after');
});

test('a second finger abandons the swipe', async () => {
  const message = document.getElementById('message')!;
  pointer++;
  await act(async () => { fire('pointerdown', message, 8, 200); fire('pointermove', message, 150, 200); });
  assert.equal(shell().dataset.edgeSwipe, 'back');
  await act(async () => { fire('pointerdown', message, 300, 400, { pointerId: 99, isPrimary: false }); });
  await settle();
  await act(async () => { fire('pointerup', message, 250, 200); });
  await settle();
  assert.equal(shell().dataset.edgeSwipe, undefined);
  assert.deepEqual(gone, []);
});

test('a refused Back puts the screen back', async () => {
  // The route doesn't change after go(): a guard kept the screen.
  await drag(document.getElementById('message')!, [8, 150, 300]);
  assert.deepEqual(gone, ['chat alpha']);
  assert.equal(shell().dataset.edgeSwipe, 'back', 'still out while Back answers');
  await act(() => new Promise(resolve => setTimeout(resolve, 450)));
  assert.equal(shell().dataset.edgeSwipe, undefined);
});

test('on the list, a swipe left anywhere returns to the chat it left', async () => {
  await show({ route: 'list', back: false, forward: true });
  assert.equal((await drag(document.getElementById('message')!, [8, 100, 250])).swipe, undefined, 'no Back from the list');
  const mid = await drag(document.getElementById('message')!, [300, 270, 150, 40]);
  assert.equal(mid.swipe, 'forward');
  assert.equal(forwarded, 1);
  await show({ route: 'chat alpha', back: true, forward: false });
  assert.equal(shell().dataset.edgeSwipe, undefined);
});

test('a quick flick goes back from a short distance', async () => {
  pointer++;
  const message = document.getElementById('message')!;
  await act(async () => {
    for (const [type, x, t] of [['pointerdown', 8, 0], ['pointermove', 30, 16], ['pointermove', 60, 32], ['pointerup', 80, 48]] as const) {
      const event = new PointerEvent(type, { bubbles: true, pointerType: 'touch', isPrimary: true, pointerId: pointer, clientX: x, clientY: 200 });
      Object.defineProperty(event, 'timeStamp', { value: clock + t });
      message.dispatchEvent(event);
    }
  });
  await settle();
  assert.deepEqual(gone, ['chat alpha'], '72px in 48ms');
});

test("the message swipe that cites a reply stays clear of the back swipe's edge zone", async () => {
  const left = shell().getBoundingClientRect().left;
  assert.equal(inBackSwipeZone(left + 4), true);
  assert.equal(inBackSwipeZone(left + EDGE_ZONE), true);
  assert.equal(inBackSwipeZone(left + EDGE_ZONE + 1), false);
  // Without Back (the list, a desktop window), nothing is reserved.
  await show({ route: 'list', back: false, forward: true });
  assert.equal(inBackSwipeZone(left + 4), false);
});
