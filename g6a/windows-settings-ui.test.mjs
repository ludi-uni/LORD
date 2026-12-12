import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source=fs.readFileSync(new URL('./request-ui/windows-settings.jsx',import.meta.url),'utf8');

test('Windows settings view is read-only until an explicit action',()=>{
  assert.match(source,/api\('desktop\/settings',\{signal:controller\.signal\}\)/);
  assert.match(source,/error\?\.status===404\)\{setSettings\(null\);setState\(\{loading:false,hidden:true/);
  assert.match(source,/if\(state\.hidden\)return null/);
  assert.match(source,/api\('desktop\/notifications',\{body:\{completed:noticeDraft\.completed,held:noticeDraft\.held,previous:noticeDraft\.previous\}\}\)/);
  assert.match(source,/api\('desktop\/startup',\{body:\{mode:startupDraft\.mode,previous:startupDraft\.previous\}\}\)/);
  assert.match(source,/api\('desktop\/test',\{body:\{\}\}\)/);
});

test('Windows settings makes stale, cancellation, and notification limits explicit',()=>{
  assert.match(source,/error\?\.status===409\?'通知設定が更新されています。再取得してからもう一度確認してください。'/);
  assert.match(source,/error\?\.status===403\?'起動設定の変更は Windows の確認で取り消されました。'/);
  assert.match(source,/Windows に表示されたことは、この画面では確認できません。/);
  assert.match(source,/ブラウザーを閉じていても、LORD のローカルサーバーが動作している必要があります。/);
  assert.match(source,/この画面を開いただけでは AI や Windows の権限・設定を変更しません。/);
});

test('production settings keep Windows-host actions and Access startup boundaries explicit',()=>{
  assert.match(source,/value\.production===undefined\|\|typeof value\.production==='boolean'/);
  assert.match(source,/const production=settings\.production===true/);
  assert.match(source,/LORD を動かしている Windows ホスト PC で行われます。スマートフォンやリモートのブラウザーには表示されません。/);
  assert.match(source,/production\?'LORD-Access\.lnk':'LORD\.lnk'/);
  assert.match(source,/トンネルの起動・停止は別の運用/);
  assert.match(source,/この設定で Access を無効化することはありません。/);
  assert.match(source,/初期設定は「起動しない」です。/);
});
