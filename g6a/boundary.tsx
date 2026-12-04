// R2.9 render-failure containment. Recovery only re-renders or navigates; it never sends, retries or approves.
// The fallback deliberately omits the error message, which may echo state values.
import {Component,type ReactNode} from 'react';
export class Boundary extends Component<{children:ReactNode,label:string,root?:boolean,onHome?:()=>void},{failed:boolean}>{
  state={failed:false};
  static getDerivedStateFromError(){return {failed:true}}
  componentDidCatch(){/* React reports the original error to the console in development; nothing is sent anywhere. */}
  render(){if(!this.state.failed)return this.props.children;return <article role="alert" className="render-failure"><small>DISPLAY ERROR</small><h2>{this.props.label}を表示できません</h2><p>画面のデータの一部が不足しているか、想定と異なる形式です。この画面の表示だけを停止しました。外部への送信・再実行・承認は行っていません。</p><p>{this.props.root?'「チャットへ移動」で画面を読み込み直します（状態の取得のみ。送信・承認はしません）。':'左のメニューから他の画面へ移動できます。'}</p>{this.props.onHome&&<button onClick={()=>{this.setState({failed:false});this.props.onHome!()}}>チャットへ移動</button>} <button onClick={()=>this.setState({failed:false})}>もう一度表示</button></article>}
}
