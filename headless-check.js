// Headless smoke of the real served page: parse, stub browser APIs, run inline JS.
const fs = require('fs');
const { JSDOM } = require('jsdom');
const html = fs.readFileSync('/tmp/served.html', 'utf8');

const errors = [];
const dom = new JSDOM(html, {
  url: 'http://localhost:3000/',
  runScripts: 'outside-only',
  pretendToBeVisual: true,
});
const { window } = dom;

const ctxStub = {
  setTransform() {}, clearRect() {}, fillRect() {},
  createLinearGradient() { return { addColorStop() {} }; },
  fillStyle: null,
};
window.HTMLCanvasElement.prototype.getContext = () => ctxStub;
window.matchMedia = () => ({ matches: false, addEventListener() {}, addListener() {}, removeEventListener() {} });
window.fetch = async () => ({ json: async () => ({}) });
window.io = () => ({ on() {}, emit() {} });

const scripts = [...window.document.querySelectorAll('script')];
const inline = scripts.filter((s) => !s.src);
console.log('inline scripts found:', inline.length);
for (const s of inline) {
  try { window.eval(s.textContent); } catch (e) {
    errors.push(String(e && e.stack || e));
  }
}

const $ = (id) => window.document.getElementById(id);
console.log('countryPick options:', $('countryPick') ? $('countryPick').options.length : 'MISSING');
console.log('regCountry options:', $('regCountry') ? $('regCountry').options.length : 'MISSING');
console.log('favPills children:', $('favPills') ? $('favPills').children.length : 'MISSING');
console.log('start disabled (correct until 18+):', $('startBtn') ? $('startBtn').disabled : 'MISSING');
console.log('title:', window.document.title);
if (errors.length) {
  console.error('\nRUNTIME ERRORS:\n' + errors.join('\n---\n'));
  process.exit(1);
} else {
  console.log('\nNO RUNTIME ERRORS');
}
