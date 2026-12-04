export function assignmentChanged(previousRoles, previousModels, nextRoles, nextModels) {
  return mapChanged(previousRoles, nextRoles) || mapChanged(previousModels, nextModels);
}

function mapChanged(previous, next) {
  const previousKeys = Object.keys(previous);
  const nextKeys = Object.keys(next);
  if (previousKeys.length !== nextKeys.length) {
    return true;
  }
  for (const key of previousKeys) {
    if (!Object.hasOwn(next, key) || next[key] !== previous[key]) {
      return true;
    }
  }
  return false;
}
