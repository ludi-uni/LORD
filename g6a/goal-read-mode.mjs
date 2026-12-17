// Shared by the host registration, dispatch and approval screen. Older
// contracts never gain worker pairing when a host is upgraded.
export function goalReadMode(contextMode){
  const editExcerpts=contextMode==='windowed-excerpts-v1';
  const pairWorkerPages=editExcerpts||contextMode==='windowed-pairs-both-v1';
  const pairReviewPages=pairWorkerPages||contextMode==='windowed-pairs-v1';
  const windowed=pairReviewPages||contextMode==='windowed-v1';
  return {focused:windowed||contextMode==='focused-v1',windowed,pairWorkerPages,pairReviewPages,editExcerpts};
}
