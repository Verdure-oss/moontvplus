import { Suspense } from 'react';

import { DetailPageClient } from '@/components/DetailPageClient';

// 影视详情页：先展示 TMDB 元信息，再列出聚合搜索结果（含测速），
// 用户可点任意源直接播放，或用「自动选择最优源」走原有优选逻辑。
export default function DetailPage() {
  return (
    <Suspense>
      <DetailPageClient />
    </Suspense>
  );
}
