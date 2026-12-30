import { expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

function installSharedDependencies(root: string): void {
  const source = dirname(dirname(fileURLToPath(import.meta.resolve("@compforge/harness-common"))));
  const target = join(root, "node_modules/@compforge/harness-common");
  mkdirSync(target, { recursive: true });
  cpSync(join(source, "dist"), join(target, "dist"), { recursive: true });
  cpSync(join(source, "package.json"), join(target, "package.json"));
  cpSync(new URL("../../", import.meta.resolve("race-signal")), join(root, "node_modules/race-signal"), { recursive: true });
}

test("published lifecycle and transport entries run in Node without protocol drivers", () => {
  const root = mkdtempSync(join(tmpdir(), "harness-toolbox-package-"));
  const target = join(root, "node_modules/@compforge/harness-toolbox");
  mkdirSync(target, { recursive: true });
  try {
    installSharedDependencies(root);
    cpSync(new URL("../dist", import.meta.url), join(target, "dist"), { recursive: true });
    cpSync(new URL("../package.json", import.meta.url), join(target, "package.json"));
    const result = spawnSync("node", ["--input-type=module", "-e", `
      import assert from 'node:assert/strict';
      import { MetricDBClient, MetricDBError } from '@compforge/harness-toolbox/metricdb';
      import { MetricDBError as SharedMetricDBError } from '@compforge/harness-toolbox/errors';
      assert.equal(MetricDBError, SharedMetricDBError);
      assert.throws(() => new MetricDBClient({request:async () => {}}, {url:'invalid'}),
        error => error instanceof MetricDBError && error instanceof ToolboxError && error.kind === 'invalid_argument');
      const metricdb = new MetricDBClient({request:async () => ({status:200,headers:{},
        body:new TextEncoder().encode(JSON.stringify({status:'success',isPartial:true,
          data:{resultType:'vector',result:[]}}))})},{url:'http://metrics',kind:'victoriametrics'});
      assert.equal((await metricdb.query('up',123.456)).isPartial,true);
      import { probeOpenSearchHealth, groupOpenSearchObservations, analyzeOpenSearch } from '@compforge/harness-toolbox/search/opensearch/health';
      assert.equal(typeof probeOpenSearchHealth, 'function');
      assert.deepEqual(analyzeOpenSearch(groupOpenSearchObservations([])), []);
      for (const path of ['mysql', 'redis', 'search/opensearch/snapshot', 'search/opensearch/analysis', 'search/opensearch/health/model', 's3/probe']) {
        await assert.rejects(import('@compforge/harness-toolbox/' + path), {code:'ERR_PACKAGE_PATH_NOT_EXPORTED'});
      }
      import { inspectKubernetesEnvironment } from '@compforge/harness-toolbox/kubernetes/environment-inspection';
      import { probeAppArmorUnconfinedAdmission } from '@compforge/harness-toolbox/kubernetes/apparmor';
      const instance = {platform:'kubernetes',environment:'test',workload:'main',namespace:'demo',pod:'one',uid:'one',container:'main'};
      const env = await inspectKubernetesEnvironment({resources:{get:async(ref)=>ref.resource === 'pods'
        ? {metadata:{name:'one',namespace:'demo',uid:'one'},spec:{nodeName:'worker',containers:[{name:'main'}]},
          status:{phase:'Running',containerStatuses:[{name:'main',state:{running:{}}}]}}
        : {metadata:{name:'worker'},status:{nodeInfo:{operatingSystem:'linux',osImage:'Test OS',kernelVersion:'6.1',architecture:'arm64'}}}},
        exec:async()=>({ok:true,stdout:'0\\n'})}, instance, {timeoutMs:1000});
      assert.equal(env.status,'complete'); assert.equal(env.podIpForward,0); assert.equal(env.nodeInfo.architecture,'arm64');
      const admission = await probeAppArmorUnconfinedAdmission({run:async()=>({ok:true})},
        {namespace:'demo',serviceAccountName:'default',image:'runtime:v1'}, {timeoutMs:1000});
      assert.equal(admission.status,'allowed');
      import { probeConnectivity, probeDns } from '@compforge/harness-toolbox/network';
      assert.equal(typeof probeConnectivity, 'function');
      import { endpointFromUrl, validateEndpoint } from '@compforge/harness-toolbox/endpoint';
      const endpoint = endpointFromUrl('https://user:secret@storage.test/object?signature=hidden');
      assert.equal(endpoint.id(), endpointFromUrl('https://storage.test:443/other').id());
      assert.deepEqual({ ...endpoint }, { scheme: 'https', host: 'storage.test', port: 443, secure: true });
      const named = endpointFromUrl('https://storage.test', { name: 'archive', description: 'Long-term storage' });
      assert.equal(named.id(), endpoint.id());
      assert.deepEqual({ ...named }, { ...endpoint, name: 'archive', description: 'Long-term storage' });
      validateEndpoint(endpoint);
      const lookup = await probeDns(named, async (_command, {stdin}) => {
        assert.equal(JSON.parse(stdin).host, named.host);
        return JSON.stringify({ attempts: [{name: named.host}], elapsedMs: 2, addresses: ['192.0.2.1'],
          resolvConf: 'nameserver 192.0.2.53' });
      }, {transport: 'system', timeoutMs: 100});
      assert.equal(lookup.status, 'passed');
      assert.equal(lookup.target.name, 'archive');
      assert.equal(lookup.resolvConf, 'nameserver 192.0.2.53');
      import { ClientManager, EnvironmentContext, clientKey } from '@compforge/harness-toolbox';
      import { ToolboxError } from '@compforge/harness-toolbox';
      import { KubernetesError, ProtocolError } from '@compforge/harness-toolbox/errors';
      const unsupported = new ProtocolError('Unsupported encrypted probe', { code: 'Unsupported' });
      assert.ok(unsupported instanceof ToolboxError);
      assert.equal(unsupported.kind, 'protocol');
      assert.equal(unsupported.code, 'Unsupported');
      import { ClientManager as Subpath } from '@compforge/harness-toolbox/client-manager';
      import { ClientManager as Common } from '@compforge/harness-common';
      import { collectClusterCompute } from '@compforge/harness-toolbox/kubernetes/compute';
      import { KubernetesSecretDataSource } from '@compforge/harness-toolbox/kubernetes/secret-datasource';
      import { DirectTransport, PodRelayTransport } from '@compforge/harness-toolbox/transport';
      const relay = new PodRelayTransport({namespace:'test', startupTimeoutMs:1000, connectTimeoutMs:1000,
        maxConnections:2, maxTargets:2, maxCandidatePods:2});
      await relay.initialize(); await relay.dispose();
      assert.equal(ClientManager, Subpath);
      assert.equal(ClientManager, Common);
      const secrets = new ClientManager();
      const secretSource = new KubernetesSecretDataSource({clientKey:'guarded-access', createClient:() => ({
        initialize:async()=>{}, dispose:async()=>{}, get:async(ref)=>{
          assert.equal(ref.namespace,'demo'); assert.equal(ref.name,'rules');
          return {metadata:{resourceVersion:'9'},data:{RULE:Buffer.from('allowed').toString('base64'),TOKEN:Buffer.from('hidden').toString('base64')}};
        }
      })}, {namespace:'demo',name:'rules'}, ['RULE']);
      const secret = await secrets.get(secretSource);
      assert.deepEqual({...((await secret.read()).values)}, {RULE:'allowed'});
      await secrets.dispose();
      assert.ok(new KubernetesError('safe', {kind:'permission_denied'}) instanceof ToolboxError);
      const forbidden = { get: async () => { throw new KubernetesError('denied',{kind:'permission_denied',code:403}); },
        list: async () => { throw new KubernetesError('denied',{kind:'permission_denied',code:403}); } };
      const compute = await collectClusterCompute(forbidden, {environment:'test', timeoutMs:1000,maxNodes:1,maxPods:1,pageSize:1});
      assert.equal(compute.nodes.status,'unavailable');
      assert.equal(compute.nodes.issues[0].kind,'permission_denied');
      assert.equal(compute.summary.capacity,undefined);
      let created = 0, closed = 0;
      const source = { clientKey: 'test', createClient: () => {
        created++; return { initialize: async () => {}, dispose: async () => { closed++; } };
      } };
      const manager = new ClientManager();
      const ctx = new EnvironmentContext({name:'fixture'}, manager, performance.now() + 1000);
      assert.ok(ctx.remainingMs > 0);
      assert.equal(ctx.clients, manager);
      assert.equal(clientKey('config', {a:1,b:2}), clientKey('config', {b:2,a:1}));
      const [a,b] = await Promise.all([manager.get(source), manager.get(source)]);
      assert.equal(a,b); assert.equal(created,1);
      const other = await manager.get({...source, clientKey:'other'});
      assert.notEqual(a,other); assert.equal(created,2);
      await manager.dispose(); await manager.dispose(); assert.equal(closed,2);
      assert.deepEqual(await new DirectTransport().connect({host:'localhost',port:1}), {host:'localhost',port:1});
    `], { cwd: root, encoding: "utf8" });
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("published S3 entry performs bounded signed reads through a mapped route in Node", () => {
  const root = mkdtempSync(join(tmpdir(), "harness-toolbox-s3-package-"));
  const target = join(root, "node_modules/@compforge/harness-toolbox");
  mkdirSync(target, { recursive: true });
  try {
    installSharedDependencies(root);
    cpSync(new URL("../dist", import.meta.url), join(target, "dist"), { recursive: true });
    cpSync(new URL("../package.json", import.meta.url), join(target, "package.json"));
    const require = createRequire(import.meta.url);
    for (const dependency of ["@aws-sdk/client-s3", "@aws-sdk/s3-request-presigner", "@smithy/node-http-handler"]) {
      const link = join(root, "node_modules", dependency);
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(dirname(require.resolve(`${dependency}/package.json`)), link, "dir");
    }
    const result = spawnSync("node", ["--input-type=module", "-e", `
      import assert from 'node:assert/strict';
      import { probeS3ReadWrite } from '@compforge/harness-toolbox/s3';
      import { probeOpenSearchHealth } from '@compforge/harness-toolbox/search/opensearch/health';
      assert.equal(typeof probeS3ReadWrite, 'function');
      const cancelled = await probeS3ReadWrite({bucket:'fixture',signal:AbortSignal.abort(),client:{},download:async()=>{throw Error('not reached')},cleanupTimeoutMs:100,presignExpiresInSeconds:60});
      assert.equal(cancelled.status,'cancelled');
      const noCluster = await probeOpenSearchHealth({search:{count:async()=>0,search:async()=>({})},timeoutMs:100});
      assert.equal(noCluster.status,'unavailable');
      import { createServer } from 'node:http';
      import { ClientManager } from '@compforge/harness-toolbox';
      import { S3DataSource, S3Error } from '@compforge/harness-toolbox/s3';
      import { ToolboxError } from '@compforge/harness-toolbox/errors';
      assert.ok(S3Error.from(new Error('native')) instanceof ToolboxError);
      import { PortForwardTransport } from '@compforge/harness-toolbox/transport';
      let headers;
      const server = createServer((req,res) => {
        headers = req.headers;
        res.setHeader('content-length', 6); res.end('abcdef');
      });
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      const manager = new ClientManager();
      try {
        const source = new S3DataSource({ endpoint:'http://s3.internal:9000', region:'us-east-1',
          credentials:{accessKeyId:'test-access',secretAccessKey:'test-secret'} },
          {concurrency:1,connectTimeoutMs:500,requestTimeoutMs:1000},
          {key:'fixture',transport:new PortForwardTransport(async () => ({host:'127.0.0.1',port:server.address().port}))});
        const client = await manager.get(source);
        const signed = new URL(await client.presignGetObject('bucket','key',{expiresIn:60,versionId:'v1'}));
        assert.equal(signed.host,'s3.internal:9000');
        assert.equal(signed.searchParams.get('versionId'),'v1');
        assert.equal(signed.searchParams.get('X-Amz-Expires'),'60');
        assert.ok(signed.searchParams.get('X-Amz-Signature'));
        const value = await client.readObject('bucket','key',{maxBytes:3});
        assert.equal(Buffer.from(value.bytes).toString(),'abc');
        assert.equal(value.truncated,true);
        assert.equal(headers.host,'s3.internal:9000');
        assert.match(headers.authorization,/AWS4-HMAC-SHA256/);
        const abort = new AbortController(); abort.abort();
        await assert.rejects(client.headBucket('bucket',{signal:abort.signal}));
      } finally {
        await manager.dispose(); server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
      }
    `], { cwd: root, encoding: "utf8", timeout: 10_000 });
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("published MySQL query helpers preserve typed parameters and isolated cached rows in Node", () => {
  const root = mkdtempSync(join(tmpdir(), "harness-toolbox-query-package-"));
  const target = join(root, "node_modules/@compforge/harness-toolbox");
  mkdirSync(target, { recursive: true });
  try {
    installSharedDependencies(root);
    cpSync(new URL("../dist", import.meta.url), join(target, "dist"), { recursive: true });
    cpSync(new URL("../package.json", import.meta.url), join(target, "package.json"));
    const require = createRequire(import.meta.url);
    symlinkSync(dirname(require.resolve("mysql2/package.json")), join(root, "node_modules/mysql2"), "dir");
    const result = spawnSync("node", ["--input-type=module", "-e", `
      import assert from 'node:assert/strict';
      import { withReadScope, queryLimited } from '@compforge/harness-toolbox/db/mysql';
      const target = {host:'db',port:3306,database:'app',user:'reader',password:'fixture'};
      let reads = 0;
      const inner = {
        query: async (_target,sql,values) => {
          reads++; assert.ok(sql.endsWith('LIMIT 2')); assert.equal(values[0],1n);
          return [{bytes:Buffer.from('ok'),date:new Date(0)}, {extra:true}];
        },
        queryOne: async () => undefined,
        close: async () => { throw new Error('borrower must not close underlying connection'); },
      };
      const controller = new AbortController();
      const { DataLoader } = await import('@compforge/harness-toolbox/data-loader');
      const scope = new DataLoader({maxEntries:8,maxBytes:4096,signal:controller.signal});
      const cache = withReadScope(inner, scope);
      const statement = {sql:'SELECT value FROM items WHERE id = ?',values:[1n]};
      const first = await queryLimited(cache,target,statement,1);
      assert.equal(first.truncated,true);
      // Shared observations must not be mutated.
      const second = await queryLimited(cache,target,statement,1);
      assert.ok(Buffer.isBuffer(second.rows[0].bytes));
      assert.equal(second.rows[0].bytes.toString(),'ok');
      assert.ok(second.rows[0].date instanceof Date);
      assert.equal(reads,1);
      controller.abort(new Error('finished'));
      await assert.rejects(queryLimited(cache,target,statement,1),/finished/);
      await cache.close();
      await scope.close();
    `], { cwd: root, encoding: "utf8", timeout: 10_000 });
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("published OpenSearch entry falls back and does not replay reads on a reused socket in Node", () => {
  const root = mkdtempSync(join(tmpdir(), "harness-toolbox-opensearch-package-"));
  const target = join(root, "node_modules/@compforge/harness-toolbox");
  mkdirSync(target, { recursive: true });
  try {
    installSharedDependencies(root);
    cpSync(new URL("../dist", import.meta.url), join(target, "dist"), { recursive: true });
    cpSync(new URL("../package.json", import.meta.url), join(target, "package.json"));
    const require = createRequire(import.meta.url);
    const link = join(root, "node_modules/@opensearch-project/opensearch");
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(dirname(require.resolve("@opensearch-project/opensearch/package.json")), link, "dir");
    const sdk = join(root, "node_modules/@volcengine/apmplusserver");
    mkdirSync(dirname(sdk), { recursive: true });
    symlinkSync(dirname(require.resolve("@volcengine/apmplusserver/package.json")), sdk, "dir");
    const result = spawnSync("node", ["--input-type=module", "-e", `
      import assert from 'node:assert/strict';
      import { createServer } from 'node:http';
      import { openOpenSearch } from '@compforge/harness-toolbox/search/opensearch';
      import { JaegerReader } from '@compforge/harness-toolbox/tracedb/jaeger';
      import { APMPlusReader } from '@compforge/harness-toolbox/tracedb/apmplus';
      assert.equal(typeof JaegerReader.prototype.countSpans, 'function');
      assert.equal(typeof JaegerReader.prototype.spanPages, 'function');
      assert.equal(typeof APMPlusReader, 'function');
      import { DirectTransport, Transport } from '@compforge/harness-toolbox/transport';
      let queries = 0, connects = 0;
      const routes = [];
      const server = createServer((req,res) => {
        if (req.method === 'HEAD') res.end();
        else { queries++; req.socket.destroy(); }
      });
      await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
      let client;
      try {
        client = await openOpenSearch({ node: 'http://missing.invalid:9200', auth: {}, requestTimeoutMs: 500 },
          new Transport([new DirectTransport(), {kind:'tcp',name:'pod-relay',connect:async () => {
            connects++; return {host:'127.0.0.1',port:server.address().port};
          }}]), {onRoute: route => routes.push(route)});
        await assert.rejects(client.search('spans',{}));
        assert.equal(queries,1); assert.equal(connects,1);
        assert.deepEqual(routes,[{transport:'pod-relay',reason:'ConnectionError'}]);
      } finally {
        await client?.close(); server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
      }
    `], { cwd: root, encoding: "utf8", timeout: 5000 });
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});


test("published file sources preserve Common type identity and read bytes in Node without protocol drivers", () => {
  const root = mkdtempSync(join(tmpdir(), "harness-toolbox-file-package-"));
  const target = join(root, "node_modules/@compforge/harness-toolbox");
  mkdirSync(target, { recursive: true });
  try {
    installSharedDependencies(root);
    cpSync(new URL("../dist", import.meta.url), join(target, "dist"), { recursive: true });
    cpSync(new URL("../package.json", import.meta.url), join(target, "package.json"));
    writeFileSync(join(root, "config"), new Uint8Array([0, 255, 128, 10]));
    const result = spawnSync("node", ["--input-type=module", "-e", `
      import assert from 'node:assert/strict';
      import { ClientManager, FileDataSource as Common } from '@compforge/harness-common';
      import { FileDataSource, LocalFileDataSource, PodFileDataSource } from '@compforge/harness-toolbox/file';
      assert.equal(FileDataSource, Common);
      const source = new LocalFileDataSource(['./config', './missing'], {concurrency:1});
      assert.ok(source instanceof Common);
      const manager = new ClientManager();
      try {
        const client = await manager.get(source);
        const result = await client.read({maxBytes:4,maxTotalBytes:4,timeoutMs:1000});
        assert.equal(result[0].status, 'ok'); assert.deepEqual(result[0].bytes, new Uint8Array([0,255,128,10]));
        assert.equal(result[1].status, 'error'); assert.equal(result[1].error.kind, 'resource_not_found');
        assert.equal((await client.read({maxBytes:3,maxTotalBytes:4,timeoutMs:1000}))[0].error.kind, 'limit_exceeded');
        let execs = 0;
        const access = {clientKey:'test',createClient:() => ({
          initialize:async()=>{},dispose:async()=>{},exec:async(_namespace,_target,_command,options)=>{
            execs++;
            const wire = Buffer.concat([Buffer.from([255,0,0]), Buffer.from('000')]).toString('base64');
            const failed = Buffer.concat([Buffer.from([0]), Buffer.from('001')]).toString('base64');
            options.onStdoutBytes(Buffer.from('0 '+wire+'\\n1 '+failed+'\\n'));
            return {ok:true};
          }
        })};
        const pod = new PodFileDataSource(access, {namespace:'ns',pod:'p',container:'app'}, ['/config', '/missing'], {concurrency:1});
        assert.ok(pod instanceof Common);
        const podResults = await (await manager.get(pod)).read({maxBytes:2,maxTotalBytes:2,timeoutMs:1000});
        assert.equal(execs, 1);
        assert.equal(podResults[0].status, 'ok'); assert.deepEqual(podResults[0].bytes, new Uint8Array([255,0]));
        assert.equal(podResults[1].status, 'error'); assert.equal(podResults[1].error.kind, 'operation_failed');
      } finally { await manager.dispose(); }
    `], { cwd: root, encoding: "utf8", timeout: 10_000 });
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const mode of ["fallback", "no-replay", "cancel", "sentinel", "cluster"]) {
  test(`published Redis client ${mode} uses actual sockets and releases them in Node`, () => {
    const root = mkdtempSync(join(tmpdir(), "harness-toolbox-redis-package-"));
    const target = join(root, "node_modules/@compforge/harness-toolbox");
    try {
      installSharedDependencies(root);
      mkdirSync(target, { recursive: true });
      cpSync(new URL("../dist", import.meta.url), join(target, "dist"), { recursive: true });
      cpSync(new URL("../package.json", import.meta.url), join(target, "package.json"));
      const require = createRequire(import.meta.url);
      const redis = dirname(dirname(require.resolve("@redis/client")));
      mkdirSync(join(root, "node_modules/@redis"), { recursive: true });
      symlinkSync(redis, join(root, "node_modules/@redis/client"));
      const result = spawnSync("node", [fileURLToPath(new URL("./fixtures/redis-client.mjs", import.meta.url)), mode], {
        cwd: root, encoding: "utf8", timeout: 4000,
        env: { ...process.env, REDIS_PACKAGE_ENTRY: join(target, "dist/kv/redis/index.js") },
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe("disposed");
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 5000);
}

// Verify the published entry and natural process exit independently of the Bun test runtime.
test("published HTTP client retains DNS SNI, IP identity and cancellation cleanup in Node", () => {
  const root = mkdtempSync(join(tmpdir(), "harness-toolbox-http-package-"));
  const target = join(root, "node_modules/@compforge/harness-toolbox");
  mkdirSync(target, { recursive: true });
  try {
    installSharedDependencies(root);
    cpSync(new URL("../dist", import.meta.url), join(target, "dist"), { recursive: true });
    cpSync(new URL("../package.json", import.meta.url), join(target, "package.json"));
    cpSync(new URL("./fixtures/pod-log-tls", import.meta.url), join(root, "tls"), { recursive: true });
    const require = createRequire(import.meta.url);
    for (const name of ["@smithy/core", "@smithy/node-http-handler"]) {
      const link = join(root, "node_modules", name);
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(dirname(require.resolve(`${name}/package.json`)), link, "dir");
    }
    const result = spawnSync("node", ["--input-type=module", "-e", `
      import assert from 'node:assert/strict';
      import {createServer} from 'node:https';
      import {readFileSync} from 'node:fs';
      import {HttpClient} from '@compforge/harness-toolbox/http';
      import {PortForwardTransport} from '@compforge/harness-toolbox/transport';
      const pem = name => readFileSync('tls/'+name+'.pem','utf8');
      const names = [], hosts = [];
      let received;
      const started = new Promise(resolve => { received = resolve; });
      const server = createServer({key:pem('server-key'),cert:pem('server-cert')},(req,res)=>{
        hosts.push(req.headers.host);
        if(req.url === '/slow') { res.write('partial'); received(); } else res.end('ok');
      });
      server.on('secureConnection',socket=>names.push(socket.servername));
      await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
      let released=0;
      const route=new PortForwardTransport(async()=>({host:'127.0.0.1',port:server.address().port}),()=>{released++;});
      const limits={concurrency:1,connectTimeoutMs:500,requestTimeoutMs:1000,maxResponseBytes:100};
      const clients=[];
      try {
        for(const host of ['localhost','127.0.0.1']) {
          const http=new HttpClient({endpoint:'https://'+host+':9000',ca:pem('ca')},route,limits);clients.push(http);
          if(host === 'localhost') assert.equal((await http.request('/')).status,200);
          else await assert.rejects(http.request('/'), {code:'ERR_TLS_CERT_ALTNAME_INVALID'});
          await http.dispose();
          assert.equal(released,0);
        }
        assert.deepEqual(names,['localhost']);
        assert.deepEqual(hosts,['localhost:9000']);
        const wrong=new HttpClient({endpoint:'https://wrong.invalid:9000',ca:pem('ca')},route,limits);clients.push(wrong);
        await assert.rejects(wrong.request('/'));
        const http=new HttpClient({endpoint:'https://localhost:9000',ca:pem('ca')},route,limits);clients.push(http);
        const abort=new AbortController(), reason=new Error('caller cancelled');
        const request=http.request('/slow',{signal:abort.signal});
        await started; abort.abort(reason);
        await assert.rejects(request, error=>error===reason);
        assert.equal((await http.request('/')).status,200);
      } finally {
        for(const http of clients) await http.dispose();
        await route.dispose(); assert.equal(released,1);
        server.closeAllConnections(); await new Promise(resolve=>server.close(resolve));
      }
    `], { cwd: root, encoding: "utf8", timeout: 5000 });
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

/** @case id=pod_log_public_package,desc=`Import the published Pod log entry`,expect=`Consumers get the transport and nanosecond boundary parser without internal paths` */
test("published Pod and Service entries expose resource capabilities in Node", () => {
  const root = mkdtempSync(join(tmpdir(), "harness-toolbox-pod-log-package-"));
  const target = join(root, "node_modules/@compforge/harness-toolbox");
  mkdirSync(target, { recursive: true });
  try {
    installSharedDependencies(root);
    cpSync(new URL("../dist", import.meta.url), join(target, "dist"), { recursive: true });
    cpSync(new URL("../package.json", import.meta.url), join(target, "package.json"));
    const require = createRequire(import.meta.url);
    for (const dependency of ["@kubernetes/client-node", "node-fetch", "ufo", "ws"]) {
      const link = join(root, "node_modules", dependency);
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(dirname(require.resolve(`${dependency}/package.json`)), link, "dir");
    }
    const result = spawnSync("node", ["--input-type=module", "-e", `
      import assert from 'node:assert/strict';
      import { ClientNodePodLogAccess, KubectlPodLogAccess, logTimestampNanos } from '@compforge/harness-toolbox/kubernetes/pod/log';
      assert.equal(typeof ClientNodePodLogAccess, 'function');
      assert.equal(typeof KubectlPodLogAccess, 'function');
      assert.equal(logTimestampNanos('2026-11-17T00:00:00.000000002Z') - logTimestampNanos('2026-11-17T00:00:00.000000001Z'), 1n);
      assert.equal(logTimestampNanos('invalid'), undefined);
      import { parsePods } from '@compforge/harness-toolbox/kubernetes/pod';
      import { parseServices, findPodsForService } from '@compforge/harness-toolbox/kubernetes/service';
      import { KubernetesAccess } from '@compforge/harness-toolbox/kubernetes/access';
      import { LogByteBudget, LogCaptureSession } from '@compforge/harness-toolbox/log';
      import { LogDataSource } from '@compforge/harness-common';
      assert.equal(typeof KubernetesAccess.prototype.logs, 'function');
      assert.equal(typeof LogCaptureSession, 'function');
      assert.equal(typeof KubernetesAccess.prototype.list, 'function');
      import { ServicePortForwarder } from '@compforge/harness-toolbox/kubernetes/service/port-forward';
      import { PodLogDataSource } from '@compforge/harness-toolbox/kubernetes/pod/log/datasource';
      assert.equal(typeof ServicePortForwarder.create, 'function');
      assert.equal(typeof PodLogDataSource, 'function');
      assert.equal(typeof LogByteBudget, 'function');
      assert.ok(PodLogDataSource.prototype instanceof LogDataSource);
      const pods = parsePods(JSON.stringify({items:[{metadata:{name:'one',namespace:'demo',labels:{app:'api'}},status:{phase:'Running'}}]}),'demo');
      const services = parseServices(JSON.stringify({items:[{metadata:{name:'api',namespace:'demo'},spec:{selector:{app:'api'},ports:[{port:80}]}}]}),'demo');
      assert.deepEqual(findPodsForService(services,pods,'api','demo').map(pod=>pod.name),['one']);
      for (const path of ['kubernetes/log-timestamp', 'kubernetes/client-node-pod-log',
        'kubernetes/pod-log', 'kubernetes/pod-log-datasource', 'kubernetes/log-capture-plan',
        'kubernetes/service-port-forward', 'kubernetes/pod/log/client-node', 'kubernetes/pod/log/timestamp']) {
        await assert.rejects(import('@compforge/harness-toolbox/' + path), {code:'ERR_PACKAGE_PATH_NOT_EXPORTED'});
      }
    `], { cwd: root, encoding: "utf8", timeout: 10_000 });
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
