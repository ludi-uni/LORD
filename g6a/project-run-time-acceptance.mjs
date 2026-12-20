import {projectTestQualityAcceptance} from './project-test-quality.mjs';

// Preserve the original registration entry point, inspection ID and result parser.
export function projectRunTimeAcceptance(options){
  return projectTestQualityAcceptance({...options,inspections:['run-time']});
}
