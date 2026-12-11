import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFile } from "node:fs/promises"
import process from "node:process"
import { URL } from "node:url"
import test from "node:test"

const specUrl = new URL("./map-zoom-longtask.live.spec.ts", import.meta.url)
const configUrl = new URL("../../playwright.live.config.ts", import.meta.url)
const mapFeatureUrl = new URL("../../src/features/map/MapFeature.tsx", import.meta.url)
const mapLibreUrl = new URL("../../src/components/map/MapLibreMap.tsx", import.meta.url)
const mapPageUrl = new URL("../../src/pages/Map.tsx", import.meta.url)
const gestureSpecUrl = new URL("./map-gesture-isolation.live.spec.ts", import.meta.url)
const planUrl = new URL("../../../docs/superpowers/plans/MVP_MASTER_PLAN.md", import.meta.url)
const diagnosticUrl = new URL("./map-zoom-longtask-diagnostic.ts", import.meta.url)
const measurementUrl = new URL("./map-zoom-longtask-measurement.ts", import.meta.url)

function reportInChild(calls) {
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import { reportMapZoomLongTasks } from ${JSON.stringify(diagnosticUrl.href)};\n${calls}`,
    ],
    { encoding: "utf8" }
  )
  assert.equal(result.status, 0)
  assert.equal(result.stderr, "")
  return result.stdout
}

test("map zoom long-task acceptance observes the real MapLibre browser path", async () => {
  let spec
  try {
    spec = await readFile(specUrl, "utf8")
  } catch {
    assert.fail("the live map zoom long-task scenario must exist")
  }

  const [config, mapFeature, mapLibre, mapPage, gestureSpec, plan] = await Promise.all([
    readFile(configUrl, "utf8"),
    readFile(mapFeatureUrl, "utf8"),
    readFile(mapLibreUrl, "utf8"),
    readFile(mapPageUrl, "utf8"),
    readFile(gestureSpecUrl, "utf8"),
    readFile(planUrl, "utf8"),
  ])

  assert.match(
    plan,
    /В v1\.1: полный lab protocol navbar CLS <0\.1, отсутствие map long tasks ≥50 ms/u
  )
  // The map loads with the page; its placeholder is only a loading state.
  assert.match(mapFeature, /data-testid="map-loading-placeholder"/u)
  assert.doesNotMatch(mapFeature, /map-activation-placeholder|setMapReady/u)
  assert.match(mapLibre, /https:\/\/tiles\.openfreemap\.org\/styles\/bright/u)
  assert.match(mapLibre, /if \(!map \|\| !map\.loaded\(\)\)/u)

  assert.match(spec, /live MapLibre zoom has no main-thread long task at or above 50 ms/u)
  assert.match(spec, /await loginAs\(page, "student"\)/u)
  assert.match(spec, /await page\.goto\(MAP_URL/u)
  assert.doesNotMatch(spec, /map-activation-placeholder|placeholder\.click/u)
  // Both scenarios wait for the pinned resources from the navigation that loads the map on.
  assert.equal(
    [
      ...spec.matchAll(
        /waitForResponse\([\s\S]*?\/styles\/[\s\S]*?waitForResponse\([\s\S]*?\/data\/v3\/[\s\S]*?await page\.goto\(MAP_URL/gu
      ),
    ].length,
    2
  )
  // The route's loading skeleton shares the .map-viewport sizing class and is replaced by
  // the map feature, so both scenarios scroll only the feature's own fullscreen root.
  assert.match(mapFeature, /className="map-viewport [^"]*"\s+data-map-fullscreen-root=""/u)
  assert.doesNotMatch(mapPage, /data-map-fullscreen-root/u)
  assert.match(spec, /page\.locator\("\.map-viewport\[data-map-fullscreen-root\]"\)/u)
  assert.doesNotMatch(spec, /locator\("\.map-viewport"\)/u)
  assert.equal(
    [...spec.matchAll(/await mapFeatureViewport\(page\)\.scrollIntoViewIfNeeded\(\)/gu)].length,
    2
  )
  assert.match(spec, /waitForResponse\([\s\S]*?\/styles\//u)
  assert.match(spec, /waitForResponse\([\s\S]*?\/data\/v3\//u)
  assert.match(spec, /\.maplibregl-canvas/u)
  assert.match(spec, /waitForMapNetworkQuiescence/u)
  assert.match(spec, /requestAnimationFrame/u)
  assert.match(spec, /PerformanceObserver/u)
  assert.match(spec, /type:\s*["']longtask["']/u)
  assert.match(spec, /LONG_TASK_THRESHOLD_MS\s*=\s*50/u)
  assert.match(spec, /sample\.duration\s*>=\s*LONG_TASK_THRESHOLD_MS/u)
  assert.match(spec, /if \(blockingTasks\.length > 0\)[\s\S]*?reportMapZoomLongTasks\(/u)
  assert.match(spec, /blockingTasks\.map\(\(\{ step, phase, duration \}\)/u)
  assert.match(spec, /const ZOOM_STEPS\s*=\s*3/u)
  assert.match(spec, /getByRole\("button",\s*\{\s*name: \/Приблизить\|Zoom in\/u\s*\}\)/u)
  assert.match(spec, /await zoomIn\.click\(\)/u)
  assert.match(spec, /toEqual\(\s*\[\s*\]\s*\)/u)
  assert.match(spec, /browserName !== ["']chromium["']/u)
  // The only interception allowed is the pinned tile fixture for the external
  // public host; the stand must not depend on that host being reachable.
  assert.match(spec, /page\.route\(`https:\/\/\$\{MAP_RESOURCE_HOST\}\/styles\/\*\*`/u)
  assert.match(spec, /page\.route\(`https:\/\/\$\{MAP_RESOURCE_HOST\}\/data\/v3\/\*\*`/u)
  assert.doesNotMatch(spec, /routeWebSocket|useMockApi|waitForTimeout/u)
  assert.equal([...spec.matchAll(/page\.route\(/gu)].length, 2)
  assert.doesNotMatch(spec, /page\.request\.(?:post|put|patch|delete)/u)

  assert.match(gestureSpec, /page\.route\(["']https:\/\/tiles\.openfreemap\.org\/styles/u)
  assert.match(config, /testDir: "\.\/tests\/e2e-live"/u)
  assert.match(config, /testMatch:\s*\/\.\*\\\.live\\\.spec\\\.ts\$\//u)
  assert.match(config, /name: "desktop"/u)
  assert.match(config, /name: "mobile"/u)
})

test("map zoom diagnostics emit only bounded duration and phase records", () => {
  assert.equal(
    reportInChild(
      `reportMapZoomLongTasks('desktop', 0, [{step:0,phase:0,duration:50,rawTiming:15.25}, {step:2,phase:3,duration:62.4,origin:'private'}])`
    ),
    "UE_LIVE_MAP_ZOOM_V1 project=desktop attempt=0 sample=1 total=2 step=0 phase=0 duration_ms=50\n" +
      "UE_LIVE_MAP_ZOOM_V1 project=desktop attempt=0 sample=2 total=2 step=2 phase=3 duration_ms=63\n"
  )
})

test("map zoom diagnostics reject malformed inputs without coercion or leakage", () => {
  assert.equal(
    reportInChild(`
      const malicious = {toString(){throw new Error('private')}};
      const sample = {step:1,phase:1,duration:50};
      reportMapZoomLongTasks('desktop\\nprivate',0,[sample]);
      reportMapZoomLongTasks(malicious,0,[sample]);
      reportMapZoomLongTasks('desktop',2,[sample]);
      reportMapZoomLongTasks('desktop',0,[]);
      reportMapZoomLongTasks('desktop',0,null);
      reportMapZoomLongTasks('desktop',0,[null,'private']);
      reportMapZoomLongTasks('desktop',0,[{step:'1\\nprivate',phase:1,duration:50}]);
      reportMapZoomLongTasks('desktop',0,[{step:1.5,phase:1,duration:50}]);
      reportMapZoomLongTasks('desktop',0,[{step:1,phase:5,duration:50}]);
      reportMapZoomLongTasks('desktop',0,[{step:1,phase:1.5,duration:50}]);
      reportMapZoomLongTasks('desktop',0,[{step:0,phase:1,duration:50}]);
      reportMapZoomLongTasks('desktop',0,[{step:1,phase:4,duration:50}]);
      reportMapZoomLongTasks('desktop',0,[{step:1,phase:1,duration:49}]);
      reportMapZoomLongTasks('desktop',0,[{step:1,phase:1,duration:Infinity}]);
      reportMapZoomLongTasks('desktop',0,[{step:1,phase:1,duration:malicious}]);
    `),
    ""
  )
})

test("map zoom diagnostics cap the number of rows and durations", () => {
  const output = reportInChild(
    `reportMapZoomLongTasks('mobile', 1, Array.from({length:20},(_,i)=>({step:3,phase:4,duration:i===0?1000000:50+i})))`
  )
  const lines = output.trimEnd().split("\n")
  assert.equal(lines.length, 8)
  assert.equal(
    lines[0],
    "UE_LIVE_MAP_ZOOM_V1 project=mobile attempt=1 sample=1 total=20 step=3 phase=4 duration_ms=60000"
  )
  assert.match(lines[7], /sample=8 total=20 step=3 phase=4 duration_ms=57$/u)
})

test("map zoom diagnostics bound aggregate counts and tolerate a closed output stream", () => {
  const output = reportInChild(`
    reportMapZoomLongTasks('mobile', 0, Array.from({length:1000},()=>({step:1,phase:2,duration:50})));
    const write = process.stdout.write;
    process.stdout.write = () => { throw new Error('private'); };
    reportMapZoomLongTasks('desktop', 0, [{step:1,phase:2,duration:50}]);
    process.stdout.write = write;
  `)
  const lines = output.trimEnd().split("\n")
  assert.equal(lines.length, 8)
  assert.match(lines[0], /sample=1 total=999 step=1 phase=2 duration_ms=50$/u)
})

test("map phase attribution uses task start times and never returns timing origins", () => {
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import assert from 'node:assert/strict';
       import {stopLongTaskMeasurement} from ${JSON.stringify(measurementUrl.href)};
       const base = performance.now() - 1000;
       const marks = Array.from({length:9}, (_,i) => ({step:Math.floor(i/3)+1, phase:i%3+1, at:base+i*2}));
       let disconnected = false;
       globalThis.requestAnimationFrame = (callback) => callback();
       globalThis.window = {
         __mapZoomMeasurementStartedAt: base - 10,
         __mapZoomPhaseMarks: marks,
         __mapZoomLongTaskSamples: [
           {startTime:base-5,duration:50},
           {startTime:base+0.5,duration:61.2},
           {startTime:base+8.5,duration:72},
           {startTime:base-11,duration:99},
         ],
         __mapZoomLongTaskObserver: {
           takeRecords: () => [{entryType:'longtask',startTime:base+16.5,duration:80}, {entryType:'longtask',startTime:performance.now(),duration:90}, {entryType:'other',startTime:base+17,duration:100}],
           disconnect: () => { disconnected = true },
         },
       };
       const result = await stopLongTaskMeasurement({evaluate: (fn) => fn()});
       assert.deepEqual(result, [
         {duration:50,step:0,phase:0},
         {duration:61.2,step:1,phase:1},
         {duration:72,step:2,phase:2},
         {duration:80,step:3,phase:3},
         {duration:90,step:3,phase:4},
       ]);
       assert.equal(disconnected, true);
       assert.deepEqual(Object.keys(window), []);`,
    ],
    { encoding: "utf8" }
  )
  assert.equal(result.status, 0)
  assert.equal(result.stderr, "")
})

test("map phase attribution falls back to unknown for incomplete or unordered markers", () => {
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import assert from 'node:assert/strict';
       import {stopLongTaskMeasurement} from ${JSON.stringify(measurementUrl.href)};
       globalThis.requestAnimationFrame = (callback) => callback();
       for (const kind of ['missing','order','time','nonfinite']) {
         const base = performance.now() - 1000;
         const marks = Array.from({length:kind === 'missing' ? 8 : 9}, (_,i) => ({step:Math.floor(i/3)+1, phase:i%3+1, at:base+i*2}));
         if (kind === 'order') marks[2].phase = 1;
         if (kind === 'time') marks[2].at = base - 1;
         if (kind === 'nonfinite') marks[2].at = NaN;
         globalThis.window = {
           __mapZoomMeasurementStartedAt: base-10,
           __mapZoomPhaseMarks: marks,
           __mapZoomLongTaskSamples: [{startTime:base+4.5,duration:50}],
         };
         assert.deepEqual(await stopLongTaskMeasurement({evaluate:(fn)=>fn()}), [{duration:50,step:0,phase:0}]);
       }`,
    ],
    { encoding: "utf8" }
  )
  assert.equal(result.status, 0)
  assert.equal(result.stderr, "")
})

test("stopping an absent map observer returns no samples", () => {
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import assert from 'node:assert/strict';
       import {stopLongTaskMeasurement} from ${JSON.stringify(measurementUrl.href)};
       globalThis.requestAnimationFrame = (callback) => callback();
       globalThis.window = {};
       assert.deepEqual(await stopLongTaskMeasurement({evaluate:(fn)=>fn()}), []);
       assert.deepEqual(Object.keys(window), []);`,
    ],
    { encoding: "utf8" }
  )
  assert.equal(result.status, 0)
  assert.equal(result.stderr, "")
})

test("post-failure map attribution starts separately after the original measurement stops", () => {
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `
    import assert from 'node:assert/strict';
    import {stopLongTaskMeasurement,readMapZoomAttribution} from ${JSON.stringify(measurementUrl.href)};
    const base=performance.now()-10000;
    const marks=Array.from({length:9},(_,i)=>({step:Math.floor(i/3)+1,phase:i%3+1,at:base+i*100}));
    const samples=[{startTime:base+120,duration:60},{startTime:base+220,duration:60},{startTime:base+390,duration:60}];
    let originalStopped=false, observed=false, drained=false, closed=false;
    globalThis.requestAnimationFrame=callback=>callback();
    globalThis.location=new URL('https://fixture.invalid/');
    globalThis.window={__mapZoomMeasurementStartedAt:base-10,__mapZoomPhaseMarks:marks,__mapZoomLongTaskSamples:samples,
      __mapZoomLongTaskObserver:{takeRecords:()=>[],disconnect:()=>{originalStopped=true}}};
    globalThis.PerformanceObserver=class {
      static supportedEntryTypes=['long-animation-frame'];
      constructor(){assert.equal(originalStopped,true)}
      observe(options){assert.deepEqual(options,{type:'long-animation-frame',buffered:true});observed=true}
      takeRecords(){drained=true;return [{entryType:'long-animation-frame',startTime:base-20,duration:480,scripts:[
        {startTime:base+121,sourceURL:'https://fixture.invalid/assets/vendor-map-ABC.js',forcedStyleAndLayoutDuration:2},
        {startTime:base+221,sourceURL:'https://fixture.invalid/assets/vendor-map-ABC.js?private=1',forcedStyleAndLayoutDuration:0},
        {startTime:base+391,sourceURL:'https://fixture.invalid/assets/vendor-map-ABC.js',forcedStyleAndLayoutDuration:0},
      ]}]}
      disconnect(){closed=true}
    };
    const page={evaluate:(fn,arg)=>fn(arg)};
    const original=await stopLongTaskMeasurement(page,50);
    assert.deepEqual(original,[{duration:60,step:1,phase:2},{duration:60,step:1,phase:3},{duration:60,step:2,phase:1}]);
    assert.equal(observed,false);
    const attribution=await readMapZoomAttribution(page);
    assert.deepEqual(attribution,[['map','rendering'],[],[]]);
    assert.equal(observed&&drained&&closed,true);
    assert.deepEqual(Object.keys(window),[]);
    assert.doesNotMatch(JSON.stringify(attribution),/fixture|private|https|startTime/u);
  `,
    ],
    { encoding: "utf8" }
  )
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, "")
})

test("post-failure attribution is best effort and never starts for passing measurements", () => {
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `
    import assert from 'node:assert/strict';
    import {stopLongTaskMeasurement,readMapZoomAttribution} from ${JSON.stringify(measurementUrl.href)};
    const base=performance.now()-10000;
    globalThis.requestAnimationFrame=callback=>callback();
    for(const failing of [false,true]){
      const marks=Array.from({length:9},(_,i)=>({step:Math.floor(i/3)+1,phase:i%3+1,at:base+i*100}));
      let closed=false,constructed=false;
      globalThis.window={__mapZoomMeasurementStartedAt:base-10,__mapZoomPhaseMarks:marks,__mapZoomLongTaskSamples:[{startTime:base+120,duration:failing?60:49}],__mapZoomLongTaskObserver:{takeRecords:()=>[],disconnect:()=>{closed=true}}};
      globalThis.PerformanceObserver=class{static supportedEntryTypes=['long-animation-frame'];constructor(){constructed=true;assert.equal(closed,true);throw Error('private')}};
      const page={evaluate:(fn,arg)=>fn(arg)};
      const result=await stopLongTaskMeasurement(page,50);
      assert.equal(constructed,false);
      assert.deepEqual(result,[{duration:failing?60:49,step:1,phase:2}]);
      assert.deepEqual(await readMapZoomAttribution(page),failing?[[]]:[]);
      assert.equal(constructed,failing);
      assert.deepEqual(Object.keys(window),[]);
    }
  `,
    ],
    { encoding: "utf8" }
  )
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, "")
})

test("post-failure attribution rejects ambiguous tasks and unsupported or unavailable records", () => {
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `
    import assert from 'node:assert/strict';
    import {stopLongTaskMeasurement,readMapZoomAttribution} from ${JSON.stringify(measurementUrl.href)};
    const base=performance.now()-10000;
    globalThis.requestAnimationFrame=callback=>callback();
    globalThis.location=new URL('https://fixture.invalid/');
    for(const kind of ['overlap','foreign','mixed','invalid','unsupported','empty','disconnect']){
      const marks=Array.from({length:9},(_,i)=>({step:Math.floor(i/3)+1,phase:i%3+1,at:base+i*100}));
      const samples=[{startTime:base+120,duration:60}];
      if(kind==='overlap')samples.push({startTime:base+121,duration:59});
      globalThis.window={__mapZoomMeasurementStartedAt:base-10,__mapZoomPhaseMarks:marks,__mapZoomLongTaskSamples:samples,__mapZoomLongTaskObserver:{takeRecords:()=>[],disconnect:()=>{}}};
      globalThis.PerformanceObserver=class{
        static supportedEntryTypes=kind==='unsupported'?[]:['long-animation-frame'];
        observe(){} disconnect(){if(kind==='disconnect')throw Error('private')}
        takeRecords(){
          if(kind==='empty'||kind==='disconnect')return [];
          const sourceURL=kind==='foreign'?'https://foreign.invalid/assets/vendor-map-ABC.js':kind==='mixed'?'https://fixture.invalid/assets/MapLibreMap-ABC.js':kind==='invalid'?'not a valid source':'https://fixture.invalid/assets/vendor-map-ABC.js';
          return [{entryType:'long-animation-frame',startTime:base+100,duration:100,scripts:[{startTime:base+122,sourceURL}]}];
        }
      };
      const page={evaluate:(fn,arg)=>fn(arg)};
      await stopLongTaskMeasurement(page,50);
      const result=await readMapZoomAttribution(page);
      assert.deepEqual(result[0],[],kind);
      assert.doesNotMatch(JSON.stringify(result),/fixture|foreign|sourceURL|startTime/u);
    }
  `,
    ],
    { encoding: "utf8" }
  )
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, "")
})

test("post-failure attribution reports bounded closed categories only", () => {
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `
    import {reportMapZoomAttribution} from ${JSON.stringify(diagnosticUrl.href)};
    reportMapZoomAttribution('mobile',1,[{attribution:['map','rendering','private','map']},{attribution:['weather']},{attribution:[]},{}]);
    reportMapZoomAttribution('mobile\\nprivate',0,[{attribution:['map']}]);
  `,
    ],
    { encoding: "utf8" }
  )
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, "")
  assert.equal(
    result.stdout,
    "UE_LIVE_MAP_ZOOM_ATTRIBUTION_V1 project=mobile attempt=1 sample=1 category=map completeness=partial\n" +
      "UE_LIVE_MAP_ZOOM_ATTRIBUTION_V1 project=mobile attempt=1 sample=1 category=rendering completeness=partial\n"
  )
})

test("post-failure attribution cannot replace a failed acceptance when output is unavailable", () => {
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `
    import assert from 'node:assert/strict';
    import {reportMapZoomAttribution} from ${JSON.stringify(diagnosticUrl.href)};
    const write=process.stdout.write;
    process.stdout.write=()=>{throw Error('private')};
    assert.doesNotThrow(()=>reportMapZoomAttribution('desktop',0,[{attribution:['map']}]));
    assert.doesNotThrow(()=>reportMapZoomAttribution('desktop',0,[null]));
    assert.doesNotThrow(()=>reportMapZoomAttribution('desktop',0,[{get attribution(){throw Error('private')}}]));
    process.stdout.write=write;
  `,
    ],
    { encoding: "utf8" }
  )
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, "")
})

test("post-failure attribution caps the output and never accepts arbitrary categories", () => {
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `
    import {reportMapZoomAttribution} from ${JSON.stringify(diagnosticUrl.href)};
    reportMapZoomAttribution('desktop',0,Array.from({length:20},()=>({attribution:['map','rendering','other','private']})));
  `,
    ],
    { encoding: "utf8" }
  )
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, "")
  const lines = result.stdout.trimEnd().split("\n")
  assert.equal(lines.length, 16)
  assert.ok(
    lines.every((line) =>
      /^UE_LIVE_MAP_ZOOM_ATTRIBUTION_V1 project=desktop attempt=0 sample=[1-8] category=(map|rendering) completeness=partial$/u.test(
        line
      )
    )
  )
})

test("post-failure attribution is bounded when its read fails or never returns", () => {
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `
    import {reportMapZoomAttributionBounded} from ${JSON.stringify(diagnosticUrl.href)};
    await reportMapZoomAttributionBounded('mobile',0,1,()=>Promise.resolve([['map']]));
    await reportMapZoomAttributionBounded('mobile',0,1,()=>{throw Error('private')});
    const timeout=globalThis.setTimeout, clear=globalThis.clearTimeout;
    globalThis.setTimeout=(callback)=>{queueMicrotask(callback);return 1};
    globalThis.clearTimeout=()=>{};
    await reportMapZoomAttributionBounded('mobile',0,1,()=>new Promise(()=>{}));
    globalThis.setTimeout=timeout;globalThis.clearTimeout=clear;
    await reportMapZoomAttributionBounded('mobile',0,1,()=>Promise.resolve(null));
    await reportMapZoomAttributionBounded('mobile',0,0,()=>{throw Error('must not read')});
    await reportMapZoomAttributionBounded('mobile',0,NaN,()=>{throw Error('must not read')});
  `,
    ],
    { encoding: "utf8" }
  )
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, "")
  assert.equal(
    result.stdout,
    "UE_LIVE_MAP_ZOOM_ATTRIBUTION_V1 project=mobile attempt=0 sample=1 category=map completeness=partial\n"
  )
})

test("afterEach diagnostics require the same explicitly failed attempt and a safe teardown reserve", () => {
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `
    import assert from 'node:assert/strict';
    import {markMapZoomFailure,reportMapZoomAfterEach} from ${JSON.stringify(diagnosticUrl.href)};
    let reads=0,deadlines=0;
    const read=()=>{reads++;return Promise.resolve([['map']])};
    const deadline=()=>{deadlines++;return performance.now()+1200};
    const info=()=>({project:{name:'mobile'},retry:1,status:'failed',expectedStatus:'passed',timeout:1200});
    const pass=info();pass.status='passed';await reportMapZoomAfterEach(pass,deadline);assert.equal(reads,0);assert.equal(deadlines,0);
    const timed=info();markMapZoomFailure(timed,1,read);timed.status='timedOut';await reportMapZoomAfterEach(timed,deadline);
    const changed=info();markMapZoomFailure(changed,1,read);changed.retry=0;await reportMapZoomAfterEach(changed,deadline);
    const project=info();markMapZoomFailure(project,1,read);project.project.name='desktop';await reportMapZoomAfterEach(project,deadline);
    const expected=info();markMapZoomFailure(expected,1,read);expected.expectedStatus='failed';await reportMapZoomAfterEach(expected,deadline);
    const timeout=info();markMapZoomFailure(timeout,1,read);timeout.timeout=1201;await reportMapZoomAfterEach(timeout,deadline);
    const short=info();markMapZoomFailure(short,1,read);await reportMapZoomAfterEach(short,()=>performance.now()+300);
    const unavailable=info();markMapZoomFailure(unavailable,1,read);await reportMapZoomAfterEach(unavailable,()=>null);
    const broken=info();markMapZoomFailure(broken,1,read);await reportMapZoomAfterEach(broken,()=>{throw Error('private')});
    const production=info();production.timeout=60000;markMapZoomFailure(production,1,read);await reportMapZoomAfterEach(production,()=>performance.now()+59300);
    for(const bad of [0,NaN,-1]) {const invalid=info();markMapZoomFailure(invalid,bad,read);await reportMapZoomAfterEach(invalid,deadline)}
    for(const field of ['project','retry','timeout','read']) {
      const invalid=info();
      if(field==='project')invalid.project.name='private';
      if(field==='retry')invalid.retry=2;
      if(field==='timeout')invalid.timeout=0;
      markMapZoomFailure(invalid,1,field==='read'?null:read);
      await reportMapZoomAfterEach(invalid,deadline);
    }
    const badInfo={get project(){throw Error('private')}};markMapZoomFailure(badInfo,1,read);
    assert.equal(reads,0);
    const eligible=info();markMapZoomFailure(eligible,1,read);await reportMapZoomAfterEach(eligible,deadline);await reportMapZoomAfterEach(eligible,deadline);
    assert.equal(reads,1);
  `,
    ],
    { encoding: "utf8" }
  )
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, "")
  assert.equal(
    result.stdout,
    "UE_LIVE_MAP_ZOOM_ATTRIBUTION_V1 project=mobile attempt=1 sample=1 category=map completeness=partial\n"
  )
})

test("map zoom login scope uses the exact literal declaration for both retries", async () => {
  const spec = await readFile(specUrl, "utf8")
  const line =
    spec
      .split(/\r?\n/u)
      .findIndex((row) => row.startsWith('test("live MapLibre zoom has no main-thread long task')) +
    1
  assert.ok(line > 0)
  const helper = new URL("./http-status-diagnostic.ts", import.meta.url)
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `
    import assert from 'node:assert/strict';
    import {createLiveOperationScope} from ${JSON.stringify(helper.href)};
    for(const [project,retry] of [['desktop',0],['mobile',1]]){
      const lines=[];
      const scope=createLiveOperationScope({project,source:'map-zoom-longtask.live.spec.ts',line:${line},retry},line=>lines.push(line));
      scope.begin('auth-login','setup').finish(200,1,1,12);
      assert.equal(lines.length,1);
      assert.match(lines[0],new RegExp('^UE_LIVE_HTTP_OPERATION_V2 project='+project+' source=map-zoom-longtask\\.live\\.spec\\.ts line=${line} retry='+retry+' '));
    }
  `,
    ],
    { encoding: "utf8" }
  )
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, "")
})

test("only the original failed zoom assertion arms the afterEach diagnostic", async () => {
  const spec = await readFile(specUrl, "utf8")
  const assertion = spec.indexOf(
    'expect(blockingTasks, "zoom must not create a main-thread long task'
  )
  const arm = spec.indexOf("markMapZoomFailure(test.info()")
  const rethrow = spec.indexOf("throw error", arm)
  const hook = spec.indexOf("test.afterEach(")
  assert.ok(assertion >= 0 && assertion < arm && arm < rethrow && rethrow < hook)
  assert.match(
    spec.slice(assertion, arm),
    /\}\s*catch \(error\)\s*\{\s*if \(blockingTasks\.length > 0\)/u
  )
  assert.doesNotMatch(spec.slice(assertion, hook), /await reportMapZoomAfterEach/u)
})

test("the R20 wheel and pinch sequence reuses the three-step long-task measurement", async () => {
  const [spec, measurement] = await Promise.all([
    readFile(specUrl, "utf8"),
    readFile(measurementUrl, "utf8"),
  ])
  const start = spec.indexOf(
    'test("live MapLibre wheel and pinch zoom have no long task at or above 50 ms"'
  )
  assert.ok(start > spec.indexOf('test("live MapLibre zoom has no main-thread long task'))
  const gesture = spec.slice(start)
  // Three gestures produce the 3 steps x 3 phases + stop mark layout the classifier orders.
  assert.match(
    spec,
    /const GESTURE_ZOOM_SEQUENCE = \["wheel-in", "pinch-in", "wheel-out"\] as const/u
  )
  assert.match(measurement, /marks\.length === 10/u)
  assert.equal([...spec.matchAll(/await routeDeterministicMapResources\(page\)/gu)].length, 2)
  assert.match(gesture, /mobile \? \{ width: 390, height: 844 \} : \{ width: 1440, height: 900 \}/u)
  assert.match(gesture, /toHaveAttribute\("lang", "ru"\)/u)
  assert.match(gesture, /toHaveAttribute\("data-color-scheme", "light"\)/u)
  assert.match(
    gesture,
    /Emulation\.setTouchEmulationEnabled", \{\s*enabled: true,\s*maxTouchPoints: 2/u
  )
  assert.match(gesture, /await startMapZoomLongTaskMeasurement\(page\)/u)
  assert.match(gesture, /await page\.mouse\.wheel\(/u)
  assert.match(gesture, /await pinchMapOpen\(page, touchSession, origin\)/u)
  for (const type of ["touchStart", "touchMove", "touchEnd"]) {
    assert.match(gesture, new RegExp(`Input\\.dispatchTouchEvent", \\{\\s*type: "${type}"`, "u"))
  }
  assert.match(gesture, /stopLongTaskMeasurement\(page, LONG_TASK_THRESHOLD_MS\)/u)
  assert.match(gesture, /sample\.duration >= LONG_TASK_THRESHOLD_MS/u)
  assert.match(gesture, /\.toEqual\(\[\]\)/u)
  assert.match(gesture, /observer\.observe\(\{ type: "longtask", buffered: false \}\)/u)
  assert.doesNotMatch(gesture, /test\.skip\(/u)
})
