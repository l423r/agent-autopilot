import { resolve } from 'node:path';
import { digest, fail, readLocalFile } from '../lib/memory-store.mjs';
import { withStateLock, writeJsonAtomic } from '../lib/state-files.mjs';
import { verifyGroup } from '../lib/evening-queue.mjs';
import { completeCheck, completeNightlyResult, loadWorkerState, sameInputs } from '../lib/worker-snapshot.mjs';
import { projectFor } from './control.mjs';

const file = 'releases.json';
const environments = ['demo', 'prod'];
const actions = ['deploy', 'rollback'];
const text = value => typeof value === 'string' && value.trim() && value.length <= 2048;
const operationId = value => typeof value === 'string' && /^[a-f0-9-]{36}\.[a-f0-9]{64}$/.test(value);
const fingerprint = value => digest(JSON.stringify(value));
const now = () => new Date().toISOString();
const event = stage => ({ stage, at: now() });
const finished = row => ['verified', 'restored', 'failed'].includes(row.history.at(-1).stage);
const conflict = () => fail(409, 'Условия изменились или среда занята. Обновите версии.');

// Trusted server code only. Neither JSON configuration nor a project file can
// supply a handler. Bind the reviewed implementation to both UUID and root.
// inspect is read-only. run must atomically enforce the supplied revision,
// permissions and external lock, deduplicate id and publish a terminal receipt.
function procedureFor(cfg, projectId, project) {
  const procedure = cfg.releaseProcedures?.get?.(projectId);
  if (procedure?.projectDir === project.projectDir && text(procedure.revision)
      && typeof procedure.inspect === 'function' && typeof procedure.run === 'function') return procedure;
}

function readJournal(cfg) {
  const bytes = readLocalFile(resolve(cfg.stateDir, file), Infinity);
  if (!bytes) return [];
  const { schemaVersion, operations, checksum } = JSON.parse(bytes);
  if (schemaVersion !== 1 || !Array.isArray(operations) || fingerprint(operations) !== checksum)
    fail(503, 'Повреждён журнал релизов');
  return operations;
}

function save(cfg, operations) {
  writeJsonAtomic(cfg.stateDir, file, { schemaVersion: 1, operations, checksum: fingerprint(operations) });
}

async function inspect(procedure, environment, operationId) {
  try {
    return await procedure.inspect({ environment, operationId });
  } catch { return null; }
}

function evidence(state) {
  if (!text(state?.version) || !text(state.source) || typeof state.healthy !== 'boolean') return null;
  return { version: state.version, source: state.source, healthy: state.healthy, at: now() };
}

// Only the registered procedure can supply current artifact measurements.
// Report-result, preview fields from the browser and the displayed project
// name are never authorization or test evidence.
const sits = procedure => procedure.projectDir === '/root/afan1' || procedure.profile === 'afan1';
const demoCommand = 'scripts/deploy-compose.sh';

function admission(cfg, procedure, environment, plan) {
  if (environment === 'demo' && !sits(procedure)) return 'existing-procedure';
  const { inputs, base } = plan;
  if (!sameInputs(inputs, inputs) || inputs.projectDir !== procedure.projectDir
      || plan.to !== (inputs.build ?? inputs.revision)) return;
  if (environment === 'demo') {
    const { targeted, related, visual } = plan;
    if (plan.rollbackReady !== true || plan.preserveData !== true || plan.script !== demoCommand
        || !Array.isArray(plan.args) || plan.args.length || typeof plan.uiChanged !== 'boolean'
        || ![targeted, related].every(c => sameInputs(c?.inputs, inputs) && completeCheck(c, inputs))
        || (plan.uiChanged && (visual?.status !== 'passed' || !text(visual.log) || !sameInputs(visual.inputs, inputs)))) return;
    return fingerprint([inputs, targeted, related, plan.uiChanged, visual]);
  }
  const last = loadWorkerState(cfg.stateDir)?.nightly?.windows.findLast(w =>
    w.snapshot?.projectDir === inputs.projectDir && w.branch === inputs.branch && w.snapshot.revision === inputs.revision);
  const proof = plan.proof ?? last?.proof;
  if (sameInputs(proof?.inputs, inputs) && completeNightlyResult(proof, { ...inputs, base }))
    return fingerprint([inputs, proof.review.sessionId, proof.log]);
  if (plan.urgent === true && procedure.nightlyGates && plan.snapshot?.base === base
      && ['projectDir', 'revision', 'branch', 'command', 'environment'].every(k => inputs[k] === plan.snapshot?.[k]))
    return 'urgent';
}

function offer(scope, state, action, previous, cfg, procedure) {
  const plan = state?.[action];
  if (!evidence(state) || state.authorized !== true || state.locked !== false || !text(state.revision)
    || plan?.compatible !== true || (action === 'rollback' && plan.safe !== true)
    || ![plan.to, plan.dataChanges, plan.backup, plan.recovery].every(text) || plan.to === state.version) return;
  const gate = action === 'deploy' ? admission(cfg, procedure, scope[1], plan) : 'rollback';
  if (!gate) return;
  const { to, dataChanges, backup, recovery } = plan;
  const preview = { action, from: state.version, to, dataChanges, backup, recovery };
  return { ...preview, version: scope[0] + '.' + fingerprint([scope, state.revision, preview, previous?.id,
    gate, gate === 'urgent' && plan.inputs]) };
}

export async function releaseStatus(cfg, projectId, project) {
  const procedure = procedureFor(cfg, projectId, project);
  const operations = readJournal(cfg).filter(row => row.projectId === projectId);
  const views = await Promise.all(environments.map(async environment => {
    const view = { environment, verified: null };
    if (!procedure) return view;
    const previous = operations.findLast(row => row.environment === environment);
    const state = await inspect(procedure, environment, previous?.id);
    view.verified = evidence(state);
    if (previous && !finished(previous)) {
      view.pending = previous.id;
    } else {
      for (const action of actions) {
        const scope = [projectId, environment, procedure.revision];
        view[action] = offer(scope, state, action, previous, cfg, procedure);
      }
    }
    return view;
  }));
  return { environments: views, operations: operations.reverse(), readOnly: !procedure };
}

function validate(body) {
  const check = body?.action === 'reconcile';
  const fields = ['projectId', 'environment', 'action', ...(check ? ['id'] : ['version', 'confirm'])];
  if (!body || Object.keys(body).some(key => !fields.includes(key))
    || (check ? !operationId(body.id) : !actions.includes(body.action) || body.confirm !== true || !operationId(body.version)))
    fail(400, 'Необходимо подтвердить выбранную операцию');
  if (!environments.includes(body.environment) || !(body.id ?? body.version).startsWith(body.projectId + '.')) fail(404);
}

function find(operations, { projectId, environment, id, action, version }) {
  const row = operations.find(row => row.id === (id ?? version));
  if (row && (row.projectId !== projectId || row.environment !== environment || (version && row.action !== action)))
    fail(404);
  if (id && !row) fail(404);
  return row;
}

// Persist the reservation before any call out. The directory lock is held
// only for synchronous journal changes, never while waiting for the server.
function reserve(cfg, body, procedure, state, urgentProof) {
  const { projectId, environment, action, version } = body;
  return withStateLock(cfg.stateDir, () => {
    const operations = readJournal(cfg);
    const existing = find(operations, body);
    if (existing) return { existing };
    const previous = operations.findLast(row => row.projectId === projectId && row.environment === environment);
    if (previous && !finished(previous)) conflict();
    if (!state) fail(503, 'Нет связи со средой');
    if (state.authorized !== true) fail(403, 'Нет права на операцию');
    const scope = [projectId, environment, procedure.revision];
    const preview = offer(scope, state, action, previous, cfg, procedure);
    if (preview?.version !== version) conflict();
    if (action === 'deploy' && environment === 'prod' && state.deploy.urgent === true
        && admission(cfg, procedure, environment, state.deploy) === 'urgent') {
      if (!urgentProof) return { urgent: true };
      if (!sameInputs(urgentProof.inputs, state.deploy.inputs)
          || !completeNightlyResult(urgentProof, state.deploy.snapshot)) conflict();
    }
    const row = { id: version, projectId, environment, procedure: procedure.revision, revision: state.revision,
      ...(action === 'deploy' && environment === 'demo' && sits(procedure) && { checkDemo: true }),
      ...preview, history: [event('prepared'), event(action === 'rollback' ? 'rolling-back' : 'deploying')] };
    operations.push(row);
    save(cfg, operations);
    return { row };
  });
}

function update(cfg, row, change) {
  return withStateLock(cfg.stateDir, () => {
    const operations = readJournal(cfg);
    const current = find(operations, row);
    if (!current) fail(404);
    if (!finished(current)) {
      change(current);
      save(cfg, operations);
    }
    return current;
  });
}

async function verify(cfg, procedure, row) {
  if (procedure.revision !== row.procedure) conflict();
  const rollback = row.action === 'rollback';
  const stage = rollback ? 'checking-recovery' : 'verifying';
  const pending = update(cfg, row, current => {
    if (current.history.at(-1).stage !== stage) current.history.push(event(stage));
  });
  if (finished(pending)) return pending;
  const state = await inspect(procedure, row.environment, row.id);
  return update(cfg, row, current => {
    const verified = evidence(state);
    const receipt = state?.receipt;
    if (!verified || receipt?.id !== row.id || !['applied', 'failed'].includes(receipt.outcome)) {
      if (current.history.at(-1).stage !== 'unknown') current.history.push(event('unknown'));
      return;
    }
    current.verified = verified;
    const ok = receipt.outcome === 'applied' && verified.version === row.to && verified.healthy
      && (!row.checkDemo || (receipt.smokePassed === true && receipt.dataPreserved === true));
    current.history.push(event(ok ? (rollback ? 'restored' : 'verified') : 'failed'));
  });
}

// The preview token already binds the project, procedure and exact inputs.
// Share only in-flight verification. Each confirmation still rechecks the
// current policy, environment and durable reservation before deployment.
const verifying = new WeakMap();
function verifyUrgent(procedure, version, snapshot) {
  if (!verifying.has(procedure)) verifying.set(procedure, new Map());
  const pending = verifying.get(procedure);
  if (!pending.has(version)) pending.set(version,
    verifyGroup(snapshot, procedure.nightlyGates, { mode: 'urgent' }).finally(() => pending.delete(version)));
  return pending.get(version);
}

export async function releaseCommand(cfg, body, currentPolicy) {
  validate(body);
  const { projectId, environment, action } = body;
  const procedure = procedureFor(cfg, projectId, projectFor(cfg, projectId));
  if (!procedure) fail(404);
  const existing = find(readJournal(cfg), body);
  if (existing) {
    if (action !== 'reconcile' || finished(existing)) return existing;
    return verify(cfg, procedure, existing);
  }
  const prepare = async proof => {
    const state = await inspect(procedure, environment);
    const latest = currentPolicy();
    if (procedureFor(latest, projectId, projectFor(latest, projectId)) !== procedure) fail(404);
    return { state, ...reserve(latest, body, procedure, state, proof) };
  };
  let reservation = await prepare();
  if (reservation.urgent) {
    const proof = await verifyUrgent(procedure, body.version, reservation.state.deploy.snapshot);
    if (proof.kind !== 'passed') conflict();
    reservation = await prepare(proof);
  }
  if (reservation.existing) return reservation.existing;
  const { row } = reservation;
  try {
    const { id, from, to, revision } = row;
    await procedure.run({ id, environment, action, from, to, revision,
      ...(row.checkDemo && { command: [demoCommand], preserveData: true }),
      ...(action === 'deploy' && reservation.state.deploy.inputs && { inputs: reservation.state.deploy.inputs }) });
  } catch {
    // A disconnected runner may already have applied the change.
  }
  return verify(cfg, procedure, row);
}
