export const nodeImage={id:'sha256:50c8e8ca1d27439048670df5883f32d57cf81cff6233222c893fd0d9884cbd81',platform:'linux/amd64',maskedVolumes:[]};
const capabilities=[{id:'container-boundary',layer:'common',depends:['runtime']},
  {id:'offline-dependencies',layer:'toolchain',depends:['runtime','image','profile','cache']},
  {id:'repository-tests',layer:'project',depends:['profile','input','cache']}];
const profile=(id,image,tools,requiredPaths,cache,commands)=>({id,version:1,image,environment:{os:'linux',tools},
  prepare:{requiredPaths,cache},network:'none',writable:['/tmp','/out'],generated:['/out'],commands,capabilities});
export const command=(argv,options={})=>({argv,setupArgv:[],cwd:'.',parser:'exit-code',minTests:0,artifacts:[],...options,
  limits:{wallMs:17000,cpuMillis:1000,memoryMiB:256,pids:48,tmpMiB:64,outMiB:1,logBytes:32768,...options.limits}});
const npm='/usr/local/bin/npm', node='/usr/local/bin/node';
const npmPrep=`mkdir /tmp/project && cp -R /src/. /tmp/project/ && cd /tmp/project && ${npm} ci --offline --ignore-scripts --no-audit --no-fund --cache /tmp/npm`;
export const nodeFixtureProfile=profile('fixture-node-npm',nodeImage,['Node.js 24','npm','Node TAP'],['package-lock.json'],null,{
  prepare:command(['/bin/sh','-ec',`${npmPrep} && cp node_modules/.package-lock.json /out/resolved.json`],{artifacts:['resolved.json']}),
  test:command(['/bin/sh','-ec',`cd /tmp/project && exec ${node} --test --test-reporter=tap`],{setupArgv:['/bin/sh','-ec',npmPrep],parser:'node-tap',minTests:1}),
  build:command([node,'build.mjs'],{artifacts:['build.txt']}),
  'static-check':command([node,'--check','build.mjs'])
});
