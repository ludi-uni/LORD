import React,{useEffect,useState} from 'react';
import {api} from './client.mjs';

const startupLabels={off:'起動しない',minimized:'最小化して起動',browser:'ブラウザーを開く',unavailable:'設定できません',conflict:'競合を解消してください'};
const valid=value=>value&&typeof value==='object'&&['off','minimized','browser','unavailable','conflict'].includes(value.startup)&&typeof value.completed==='boolean'&&typeof value.held==='boolean'&&typeof value.noticeError==='boolean'&&(value.production===undefined||typeof value.production==='boolean');

export function WindowsSettings({refresh}){
  const [settings,setSettings]=useState(null),[noticeDraft,setNoticeDraft]=useState(null),[startupDraft,setStartupDraft]=useState(null);
  const [state,setState]=useState({loading:true,hidden:false,error:'',message:''}),[reload,setReload]=useState(0),[busy,setBusy]=useState('');
  useEffect(()=>{
    if(busy)return;
    const controller=new AbortController();
    setState(value=>({...value,loading:true}));
    api('desktop/settings',{signal:controller.signal}).then(value=>{
      if(controller.signal.aborted)return;
      if(!valid(value))throw Error('Windows の設定内容を確認できませんでした。');
      setSettings(value);setState(prev=>({...prev,loading:false,hidden:false,readError:''}));
    }).catch(error=>{
      if(controller.signal.aborted)return;
      if(error?.status===404){setSettings(null);setState({loading:false,hidden:true,error:'',message:''});return;}
      setState(value=>({...value,loading:false,hidden:false,readError:'Windows の設定を読み込めませんでした。再取得してください。'}));
    });
    return()=>controller.abort();
  },[refresh,reload,busy]);
  const refreshSettings=()=>{setState(value=>({...value,error:'',message:''}));setReload(value=>value+1);};
  async function changeNotifications(){
    if(!settings||!noticeDraft||busy)return;
    setBusy('notifications');setState(value=>({...value,area:'notifications',error:'',message:''}));
    try{
      const value=await api('desktop/notifications',{body:{completed:noticeDraft.completed,held:noticeDraft.held,previous:noticeDraft.previous}});
      if(!valid(value))throw Error('Windows の設定内容を確認できませんでした。');
      setSettings(value);setNoticeDraft(null);setState(value=>({...value,message:'通知設定を保存しました。'}));
    }catch(error){setState(value=>({...value,error:error?.status===409?'通知設定が更新されています。再取得してからもう一度確認してください。':'通知設定を保存できませんでした。保存先とファイルの状態を確認してください。'}));}
    finally{setBusy('');}
  }
  async function testNotification(){
    if(busy)return;
    setBusy('test');setState(value=>({...value,area:'notifications',error:'',message:''}));
    try{
      const value=await api('desktop/test',{body:{}});
      if(value?.ok!==true)throw Error('テスト通知の送信を確認できませんでした。');
      setState(value=>({...value,message:'テスト通知を送信しました。Windows に表示されたことは、この画面では確認できません。'}));
    }catch(error){setState(value=>({...value,error:error?.status===429?'少し待ってから、もう一度テストしてください。':'テスト通知を送信できませんでした。Windows PowerShell と通知の設定を確認してください。'}));}
    finally{setBusy('');}
  }
  async function changeStartup(){
    if(!settings||!startupDraft||busy)return;
    setBusy('startup');setState(value=>({...value,area:'startup',error:'',message:''}));
    try{
      const value=await api('desktop/startup',{body:{mode:startupDraft.mode,previous:startupDraft.previous}});
      if(!valid(value))throw Error('Windows の設定内容を確認できませんでした。');
      setSettings(value);setStartupDraft(null);setState(value=>({...value,message:'起動設定を保存しました。'}));
    }catch(error){
      if(error?.status===403)setStartupDraft(null);
      setState(value=>({...value,error:error?.status===409?'起動設定が更新されています。再取得してからもう一度確認してください。':error?.status===403?'起動設定の変更は Windows の確認で取り消されました。':'起動設定を保存できませんでした。Windows のスタートアップをご確認ください。'}));
    }
    finally{setBusy('');}
  }
  if(state.hidden)return null;
  if(state.loading&&!settings)return <section className="windows-settings panel" aria-label="Windows の設定"><h2>Windows の設定</h2><p role="status">設定を読み込み中…</p></section>;
  if(!settings)return <section className="windows-settings panel" aria-label="Windows の設定"><h2>Windows の設定</h2><p role="alert">{state.readError}</p><button type="button" onClick={refreshSettings}>再取得</button></section>;
  const feedback=state.error?<p className="notice" role="alert">{state.error} <button type="button" disabled={!!busy} onClick={refreshSettings}>再取得</button></p>:state.message&&<p role="status">{state.message}</p>;
  const notices=noticeDraft??{completed:settings.completed,held:settings.held,previous:{completed:settings.completed,held:settings.held}};
  const startup=startupDraft??{mode:settings.startup,previous:settings.startup};
  const staleNotices=notices.previous.completed!==settings.completed||notices.previous.held!==settings.held;
  const staleStartup=startup.previous!==settings.startup;
  const noticeChanged=!staleNotices&&(notices.completed!==notices.previous.completed||notices.held!==notices.previous.held);
  const startupChanged=!staleStartup&&startup.mode!==startup.previous;
  const production=settings.production===true;
  return <section className="windows-settings panel" aria-labelledby="windows-settings-title"><h2 id="windows-settings-title">Windows の設定</h2>
    <p className="muted">{production?'この公開画面からの通知テストと Windows の確認は、LORD を動かしている Windows ホスト PC で行われます。スマートフォンやリモートのブラウザーには表示されません。':'ブラウザーを閉じていても、LORD のローカルサーバーが動作している必要があります。'} この画面を開いただけでは AI や Windows の権限・設定を変更しません。</p>
    {state.readError&&<p role="alert">{state.readError} <button type="button" onClick={refreshSettings}>再取得</button></p>}
    <section className="windows-settings-notifications" aria-labelledby="windows-notifications-title"><h3 id="windows-notifications-title">作業の通知</h3>
      <p className="muted">{production?'本番の納品・保留とプロジェクト実行が対象です。':'通常の依頼とプロジェクト実行が対象です。'}依頼名や本文を含めず、件数だけを通知します。{production&&' テスト通知も Windows ホスト PC にだけ送ります。'}</p>
      <p>現在：完了時 {settings.completed?'通知する':'通知しない'} ／ 保留時 {settings.held?'通知する':'通知しない'}{settings.noticeError&&' ／ Windows の通知状態を確認できません'}</p>
      <label className="check"><input type="checkbox" checked={notices.completed} disabled={!!busy} onChange={event=>setNoticeDraft({...notices,completed:event.target.checked})}/>完了時に通知する</label>
      <label className="check"><input type="checkbox" checked={notices.held} disabled={!!busy} onChange={event=>setNoticeDraft({...notices,held:event.target.checked})}/>保留時に通知する</label>
      {staleNotices&&<p role="status">別の画面で設定が変わりました。「変更を戻す」で最新の値に戻してください。</p>}
      <div className="review-actions"><button type="button" className="primary" disabled={!!busy||!noticeChanged} onClick={changeNotifications}>{busy==='notifications'?'保存中…':'通知設定を保存'}</button>{' '}
      <button type="button" disabled={!!busy||!noticeDraft} onClick={()=>setNoticeDraft(null)}>変更を戻す</button>{' '}
      <button type="button" disabled={!!busy} onClick={testNotification}>{busy==='test'?'送信中…':'テスト通知を送る'}</button></div>
      {state.area==='notifications'&&feedback}
    </section>
    <section className="windows-settings-startup" aria-labelledby="windows-startup-title"><h3 id="windows-startup-title">Windows サインイン時の自動起動</h3>
      <p>現在：{startupLabels[settings.startup]}</p>
      <label>サインイン時の動作<select value={startup.mode} disabled={!!busy||['unavailable','conflict'].includes(settings.startup)} onChange={event=>setStartupDraft({...startup,mode:event.target.value})}>
        {['unavailable','conflict'].includes(settings.startup)&&<option value={settings.startup}>{startupLabels[settings.startup]}</option>}
        {['off','minimized','browser'].map(mode=><option key={mode} value={mode}>{startupLabels[mode]}</option>)}
      </select></label>
      {['unavailable','conflict'].includes(settings.startup)&&<p className="notice" role="status">{settings.startup==='conflict'?<>既存の {production?'LORD-Access.lnk':'LORD.lnk'} をこのインストールのものと確認できません。上書きせずに停止しました。</>:production?'この公開配置には Windows ホスト PC のローカル起動機能がありません。':'自動起動には標準の保存先、ポート 4798、Windows PowerShell が必要です。'}</p>}
      <p className="muted">「最小化して起動」ではブラウザーを開きません。初期設定は「起動しない」です。変更には Windows ホスト PC での確認が必要です。{production&&' LORD-Access.lnk は既存の Access 構成で LORD を起動するだけです。トンネルの起動・停止は別の運用であり、この設定で Access を無効化することはありません。'}</p>
      {staleStartup&&<p role="status">起動設定が変わりました。「変更を戻す」で最新の値に戻してください。</p>}
      <div className="review-actions"><button type="button" className="primary" disabled={!!busy||!startupChanged||['unavailable','conflict'].includes(settings.startup)} onClick={changeStartup}>{busy==='startup'?'Windows の確認待ち…':'起動設定を変更'}</button>{' '}
      <button type="button" disabled={!!busy||!startupDraft} onClick={()=>setStartupDraft(null)}>変更を戻す</button></div>
      {state.area==='startup'&&feedback}
    </section>
  </section>;
}
