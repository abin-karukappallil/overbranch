"use client";

import React from "react";

export function TechnicalMarquee() {
  const row1Text = "SYNCTEX • BEAMER SLIDES • PDF TO LATEX • ";
  const row2Text = "REAL-TIME COLLABORATION • ZIP IMPORT & EXPORT • SELF-HOSTING • ";

  return (
    <section className="bg-black py-8 border-b-2 border-white/20 overflow-hidden select-none">
      {/* Row 1: Orange text */}
      <div className="overflow-hidden whitespace-nowrap flex py-2 border-b border-white/10">
        <div className="animate-marquee font-archivo font-black uppercase text-2xl sm:text-4xl lg:text-6xl tracking-tight text-[#00CC68] shrink-0">
          <span>{row1Text.repeat(8)}</span>
        </div>
      </div>

      {/* Row 2: White text reverse */}
      <div className="overflow-hidden whitespace-nowrap flex py-2">
        <div className="animate-marquee-reverse font-archivo font-black uppercase text-2xl sm:text-4xl lg:text-6xl tracking-tight text-white shrink-0">
          <span>{row2Text.repeat(8)}</span>
        </div>
      </div>
    </section>
  );
}
