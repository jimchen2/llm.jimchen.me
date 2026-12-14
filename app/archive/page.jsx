"use client";

import { useEffect } from "react";

// Keep the historical URL working while showing the archive as a sidebar view
// in the normal chat application.
export default function ArchivePage() {
  useEffect(() => {
    window.location.replace("/?view=archive");
  }, []);
  return null;
}
