const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '../..');
const source = fs.readFileSync(path.join(root, 'api/demo.js'), 'utf8');

async function execute(overrides = {}, options = {}) {
  const calls = [];
  const response = { headers: {} };
  const ctx = {
    module: { exports: {} }, URL, Date,
    process: { env: {
      RESEND_API_KEY: 'test-key', DEMO_FROM_EMAIL: 'qa@example.com',
      DEMO_TO_EMAIL: 'qa@example.com', SUPABASE_URL: 'https://db.invalid',
      SUPABASE_SERVICE_ROLE_KEY: 'test-key', NAVIGATOR_API_BASE_URL: 'https://nav.invalid',
      AA_ACTIVITY_GATEWAY_SECRET: 'test-key'
    }},
    console: { log() {}, warn() {}, error() {} },
    fetch: async (url, init) => {
      const kind = url.includes('/aa_prospects') ? 'prospect'
        : url.includes('/intake') ? 'navigator' : 'email';
      calls.push({kind, payload: JSON.parse(init.body)});
      const value = kind === 'prospect' ? [{ id: 'qa-prospect' }]
        : kind === 'navigator' ? { job_id: 'qa-job', action: 'created' }
        : { id: 'qa-email' };
      return { ok: true, status: 200, text: async () => JSON.stringify(value) };
    }
  };
  vm.runInNewContext(source, ctx);
  const body = {
    company: 'Example Roofing', name: 'Example Owner', email: 'sales@example.com',
    phone: '+1 (727) 555-0100', state: 'FL', cities: 'Clearwater', crm: 'None',
    form_started_at: String(Date.now() - 10000), ...overrides
  };
  const res = {
    setHeader(k, v) { response.headers[k] = v; },
    status(n) { response.status = n; return this; },
    json(v) { response.body = JSON.parse(JSON.stringify(v)); return this; },
    end(v) { response.status = this.statusCode || response.status; response.html = v; return this; }
  };
  await ctx.module.exports({
    method: options.method || 'POST',
    headers: { origin: 'https://www.actualassistance.com', accept: options.html ? 'text/html' : 'application/json', ...options.headers },
    body: options.json ? JSON.stringify(body) : body
  }, res);
  return { ...response, calls };
}

for (const [email, phone] of [
  ['sales@example.com', '7275550100'],
  ['owner@example.org', '(727) 555-0100'],
  ['first.last+demo@example.com', '+1 (727) 555-0100']
]) test('valid email and formatted phone: ' + email, async () => {
  const result = await execute({email, phone});
  assert.equal(result.status, 200);
  assert.equal(result.body.ok, true);
  assert.deepEqual(result.calls.map(c => c.kind), ['prospect','navigator','email','email']);
  assert.match(result.calls[0].payload.notes, /SMS Consent: NO/);
});
test('native browser receives the established thank-you redirect', async () => {
  const r = await execute({}, {html:true});
  assert.equal(r.status, 303);
  assert.equal(r.headers.Location, '/demo-thank-you.html');
  assert.equal(r.calls.length, 4);
});
test('JSON body and consent remain supported', async () => {
  const r = await execute({sms_consent:'yes'}, {json:true});
  assert.equal(r.status, 200);
  assert.match(r.calls[0].payload.notes, /SMS Consent: YES/);
});
for (const [label, body, options, status, invalid] of [
  ['invalid email', {email:'not-an-email'}, {}, 400, 'email'],
  ['email containing whitespace', {email:'first last@example.com'}, {}, 400, 'email'],
  ['letters in place of phone', {phone:'abcdefghij'}, {}, 400, 'phone'],
  ['too short phone', {phone:'123'}, {}, 400, 'phone'],
  ['honeypot', {company_website_confirm:'filled'}, {}, 400],
  ['missing timestamp', {form_started_at:''}, {}, 400],
  ['fast submit', {form_started_at:String(Date.now())}, {}, 400],
  ['foreign origin', {}, {headers:{origin:'https://foreign.invalid'}}, 403],
  ['required field absent', {company:''}, {}, 400],
  ['invalid CRM', {crm:'unknown'}, {}, 400, 'crm']
]) test(label + ' is rejected before any side effects', async () => {
  const r = await execute(body, options);
  assert.equal(r.status,status);
  assert.equal(r.calls.length,0);
  if (invalid) assert.ok(r.body.invalid.includes(invalid));
});
test('browser errors are actionable and do not expose submitted values', async () => {
  const r = await execute({email:'private-invalid-value'}, {html:true});
  assert.equal(r.status,400);
  assert.match(r.headers['Content-Type'], /text\/html/);
  assert.match(r.html, /review these fields.*email/i);
  assert.match(r.html, /support@actualassistance.com/);
  assert.doesNotMatch(r.html, /private-invalid-value/);
  assert.equal(r.calls.length,0);
});
test('form keeps matching field names and antifill protections', () => {
  const form = fs.readFileSync(path.join(root,'demo.html'),'utf8');
  assert.match(form, /action="\/api\/demo" method="POST"/);
  assert.match(form, /name="company" autocomplete="organization"/);
  assert.match(form, /name="email" autocomplete="email"/);
  assert.match(form, /name="phone" autocomplete="tel"/);
  assert.match(form, /hidden\s+aria-hidden="true"[\s\S]*?name="company_website_confirm"[\s\S]*?autocomplete="off"/);
  assert.match(form, /name="form_started_at"/);
  assert.match(form, /name="sms_consent"/);
});
