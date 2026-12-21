import { redirect } from 'next/navigation';

// Keep archived conversations available from Settings, but /archive should no
// longer open the archive view directly.
export default function ArchiveRoute() {
  redirect('/');
}
