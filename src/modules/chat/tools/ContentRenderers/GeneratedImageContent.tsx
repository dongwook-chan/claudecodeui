import React, { useEffect, useState } from 'react';

import { authenticatedFetch } from '@/shared/api';
import { ImageLightbox } from '@/modules/chat/transcript/ChatMessageImages';

type GeneratedImageContentProps = {
  /** Where agy saved the picture: `.../antigravity-cli/brain/<conversation>/<file>`. */
  imagePath: string;
  alt: string;
};

/**
 * Rendered by chat's ToolRenderer for Antigravity's generate_image result. The
 * file sits next to the conversation, outside any project, so it is fetched
 * from the provider's media route (with the auth header) and shown as a blob.
 */
export const GeneratedImageContent: React.FC<GeneratedImageContentProps> = ({ imagePath, alt }) => {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    const [conversationId, filename] = imagePath.split(/[\\/]/).slice(-2);
    let objectUrl: string | null = null;
    const controller = new AbortController();
    authenticatedFetch(
      `/api/providers/antigravity/media/${encodeURIComponent(conversationId || '')}/${encodeURIComponent(filename || '')}`,
      { signal: controller.signal },
    )
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status));
        objectUrl = URL.createObjectURL(await response.blob());
        setSrc(objectUrl);
      })
      .catch((error: unknown) => {
        if (!(error instanceof Error && error.name === 'AbortError')) setFailed(true);
      });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [imagePath]);

  if (failed) {
    return <div className="font-mono text-xs text-muted-foreground">{imagePath}</div>;
  }
  if (!src) {
    return <div className="h-48 w-48 animate-pulse rounded-md bg-muted" />;
  }
  return (
    <>
      <button type="button" onClick={() => setExpanded(true)} className="block cursor-zoom-in">
        <img src={src} alt={alt} className="max-h-80 max-w-full rounded-md border border-border/60 object-contain" />
      </button>
      {expanded && <ImageLightbox src={src} alt={alt} onClose={() => setExpanded(false)} />}
    </>
  );
};
