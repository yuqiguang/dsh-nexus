/** Shared pure resource identity; browser bundles never import host Git or filesystem code. */
export function forgeChangesAddress(owner: string, url?: string) {
  return `dsh-resource://forge-changes/${encodeURIComponent(owner)}/${url ? `change/${encodeURIComponent(url)}` : 'local'}`;
}
