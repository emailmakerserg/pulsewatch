// examples/seed-demo.js — seeds a running PulseWatch instance with realistic demo checks
const BASE_URL = (process.argv[2] || process.env.PULSEWATCH_URL || 'http://127.0.0.1:4400').replace(/\/+$/, '');
const TOKEN = process.env.OPERATOR_TOKEN || '';

async function post(path, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (TOKEN) headers.Authorization = `Bearer ${TOKEN}`;
  const res = await fetch(`${BASE_URL}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok || !data.ok) {
    throw new Error(`POST ${path} failed (${res.status}): ${JSON.stringify(data)}`);
  }
  return data.receipt;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  const demoChecks = [
    {
      name: 'Nightly PostgreSQL Backup',
      periodMs: 86_400_000,
      graceMs: 1_800_000,
      recipientId: 'dba-oncall',
      tags: 'prod database backup',
      action: async id => {
        await post('/api/checks/ping', { id, kind: 'start' });
        await sleep(120);
        await post('/api/checks/ping', { id, kind: 'ok' });
      },
    },
    {
      name: 'Billing Webhook Sync',
      periodMs: 300_000,
      graceMs: 60_000,
      recipientId: 'billing-ops',
      tags: 'prod payments webhook',
      action: async id => {
        await post('/api/checks/ping', { id, kind: 'ok' });
      },
    },
    {
      name: 'SSL Certificate Renewal',
      periodMs: 43_200_000,
      graceMs: 3_600_000,
      recipientId: 'platform-sec',
      tags: 'infra tls',
      action: async id => {
        await post('/api/checks/ping', { id, kind: 'start' });
      },
    },
    {
      name: 'Search Index Rebuild',
      periodMs: 3_600_000,
      graceMs: 600_000,
      recipientId: 'search-team',
      tags: 'search index',
      action: async id => {
        await post('/api/checks/ping', { id, kind: 'ok' });
        await post('/api/checks/pause', { id });
      },
    },
  ];

  console.log(`Seeding demo checks into ${BASE_URL}...`);
  for (const item of demoChecks) {
    const created = await post('/api/checks/create', {
      name: item.name,
      periodMs: item.periodMs,
      graceMs: item.graceMs,
      recipientId: item.recipientId,
      tags: item.tags,
    });
    await item.action(created.id);
    console.log(`  Created ${created.id}: ${item.name}`);
  }
  console.log('Done! Open the dashboard at', BASE_URL);
}

main().catch(err => {
  console.error(err.message || err);
  process.exit(1);
});
