import {defineConfig} from 'vite-plus';
import {connect} from 'node:net';
import {dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

export default defineConfig({
  base:'/request-ui/',
  esbuild:{jsx:'automatic'},
  build:{outDir:'../request-ui-dist',emptyOutDir:false},
  plugins:[{
    name:'lord-live-bundle-guard',
    apply:'build',
    async configResolved(config){
      const serving=resolve(dirname(fileURLToPath(import.meta.url)),'../request-ui-dist');
      if(resolve(config.root,config.build.outDir)!==serving)return;
      const listening=await new Promise<boolean>(done=>{
        const socket=connect({host:'127.0.0.1',port:4796});
        socket.once('connect',()=>{socket.destroy();done(true);});
        socket.once('error',()=>done(false));
        socket.setTimeout(1000,()=>{socket.destroy();done(true);});
      });
      if(listening)throw Error('本番4796の配信先には直接ビルドできません。--outDir で検証用の別フォルダを指定してください。');
    }
  },{
    name:'lord-reserved-production-port',
    apply:'serve',
    configResolved(config){
      for(const listener of [config.server,config.preview]){
        const port=Number(listener.port);
        if(port===4796||port===0)throw Error('開発・プレビュー用サーバーには、本番4796と異なるポートを指定してください。');
        // Vite normally increments a busy port until one is free.
        if(port<4796)listener.strictPort=true;
      }
    }
  }]
});
