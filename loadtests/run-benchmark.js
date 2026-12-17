import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const RESULTS_DIR = path.join(__dirname, 'results');
const ARTILLERY_BIN = path.join(ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'artillery.cmd' : 'artillery');
const CONFIG_PATH = path.join(__dirname, 'schedule-and-dashboard.yml');

fs.mkdirSync(RESULTS_DIR, { recursive: true });

async function waitForServer(url, timeoutMs = 15_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${url}/health`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Server did not become ready within ${timeoutMs}ms`);
}

function runArtillery(outputFile) {
  return new Promise((resolve, reject) => {
    const child = spawn(ARTILLERY_BIN, ['run', CONFIG_PATH, '--output', outputFile], {
      cwd: ROOT,
      shell: process.platform === 'win32',
      stdio: 'inherit'
    });
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Artillery exited with code ${code}`));
    });
  });
}

async function runPhase(label, cacheEnabled, outputFile) {
  console.log(`\n=== Running Artillery Benchmark: ${label} (CACHE_ENABLED=${cacheEnabled}) ===`);
  const serverProc = spawn(process.execPath, ['src/server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: '3000',
      CACHE_ENABLED: String(cacheEnabled)
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  serverProc.stdout.on('data', (d) => process.stdout.write(`[server] ${d}`));
  serverProc.stderr.on('data', (d) => process.stderr.write(`[server:err] ${d}`));
  serverProc.on('exit', (code, sig) => console.log(`[server] exited code=${code} sig=${sig}`));

  try {
    await waitForServer('http://127.0.0.1:3000');
    await runArtillery(outputFile);

    const metricsRes = await fetch('http://127.0.0.1:3000/metrics/cache');
    const cacheStats = await metricsRes.json();
    return cacheStats;
  } finally {
    serverProc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 800));
  }
}

function summarizeReport(reportPath) {
  const raw = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  const agg = raw.aggregate;
  const httpSummary = agg.summaries?.['http.response_time'] || {};
  const counters = agg.counters || {};
  const rates = agg.rates || {};

  const errors = Object.entries(counters)
    .filter(([k]) => k.startsWith('errors.'))
    .reduce((sum, [, v]) => sum + v, 0);

  return {
    requests: counters['http.requests'] || 0,
    responses: counters['http.responses'] || 0,
    status200: counters['http.codes.200'] || 0,
    errors,
    meanRps: rates['http.request_rate'] || 0,
    latencyMs: {
      min: httpSummary.min ?? null,
      mean: httpSummary.mean ?? null,
      median_p50: httpSummary.median ?? httpSummary.p50 ?? null,
      p95: httpSummary.p95 ?? null,
      p99: httpSummary.p99 ?? null,
      max: httpSummary.max ?? null
    }
  };
}

async function main() {
  // Ensure DB is seeded first
  const seedRun = spawnSync(process.execPath, ['src/db/seed.js'], { cwd: ROOT, stdio: 'inherit' });
  if (seedRun.status !== 0) {
    throw new Error('Database seeding failed');
  }

  const beforeFile = path.join(RESULTS_DIR, 'before.json');
  const afterFile = path.join(RESULTS_DIR, 'after.json');

  const beforeCache = await runPhase('BEFORE (Uncached DB)', false, beforeFile);
  const afterCache = await runPhase('AFTER (Tag-Indexed Cache + Coalescing)', true, afterFile);

  const beforeSummary = summarizeReport(beforeFile);
  const afterSummary = summarizeReport(afterFile);

  const comparison = {
    generatedAt: new Date().toISOString(),
    before: { ...beforeSummary, cache: beforeCache.metrics },
    after: { ...afterSummary, cache: afterCache.metrics },
    improvements: {
      meanLatencyReductionPct: Number(
        (((beforeSummary.latencyMs.mean - afterSummary.latencyMs.mean) / beforeSummary.latencyMs.mean) * 100).toFixed(2)
      ),
      p95LatencyReductionPct: Number(
        (((beforeSummary.latencyMs.p95 - afterSummary.latencyMs.p95) / beforeSummary.latencyMs.p95) * 100).toFixed(2)
      ),
      p99LatencyReductionPct: Number(
        (((beforeSummary.latencyMs.p99 - afterSummary.latencyMs.p99) / beforeSummary.latencyMs.p99) * 100).toFixed(2)
      )
    }
  };

  fs.writeFileSync(path.join(RESULTS_DIR, 'summary.json'), JSON.stringify(comparison, null, 2));
  console.log('\n=== BENCHMARK COMPARISON SUMMARY ===');
  console.log(JSON.stringify(comparison, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
