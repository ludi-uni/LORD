import React from 'react';
import {holdGuidance} from './orchestration-status.mjs';

const labels={
  delivered:['✓','納品済み'],
  undelivered:['−','未納品'],
  unconfirmed:['?','納品未確認'],
  held:['Ⅱ','保留']
};

export function StatusBadge({state,children}){
  const [icon,label]=labels[state];
  return <span className="delivery-badge" data-status={state}>
    <span aria-hidden="true">{icon}</span>{children??label}
  </span>;
}

export function HeldStatus({run}){
  const guidance=holdGuidance(run);
  return <><StatusBadge state="held"/>{guidance&&<> <strong>{guidance.label}</strong></>}</>;
}

// Count only delivery records in the selected view, never all activity or reviews.
export function DeliveryTotal({count}){
  if(!Number.isSafeInteger(count)||count<0)return null;
  return <span className="delivery-total">表示中の納品記録 <strong>{count}件</strong></span>;
}
