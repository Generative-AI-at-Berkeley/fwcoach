'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';

import { QueryView } from '@/components/common/states';
import { Page } from '@/components/layout/page';
import { landingRoute } from '@/config/nav';
import { useSession } from '@/hooks/use-session';

/**
 * The landing route depends on who is asking: a manager lands on the first
 * manager page, someone with no reports on My data. See `landingRoute`.
 */
export default function RootPage() {
  const router = useRouter();
  const session = useSession();
  const target = session.isSuccess ? landingRoute(session.data) : null;
  useEffect(() => {
    if (target !== null) router.replace(target);
  }, [router, target]);
  return (
    <Page title="Loading">
      <QueryView query={session}>{() => null}</QueryView>
    </Page>
  );
}
