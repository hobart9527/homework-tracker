import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { lookupChineseWord } from "@/lib/reading/dictionary-cccedict";
import {
  ENGLISH_WORD_PATTERN,
  lookupEnglishWord,
  normalizeEnglishWord,
} from "@/lib/prep/dictionary";

const CHINESE_CHAR_PATTERN = /^[一-龥]+$/;

export async function GET(request: Request) {
  const supabase = await createClient();
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const word = searchParams.get("word");
  const language = searchParams.get("lang");

  if (!word) {
    return NextResponse.json({ error: "Missing required parameter: word" }, { status: 400 });
  }

  if (language === "en") {
    const normalized = normalizeEnglishWord(word);
    if (!ENGLISH_WORD_PATTERN.test(normalized)) {
      return NextResponse.json(
        { error: "Invalid word format: must be an English headword" },
        { status: 400 }
      );
    }

    try {
      // Lookup only: a dictionary miss must never create a vocabulary card.
      const entry = await lookupEnglishWord(normalized);
      if (!entry) {
        return NextResponse.json(
          { word: normalized, language: "en", found: false, error: "Word not found" },
          { status: 404 }
        );
      }
      return NextResponse.json({
        word: entry.word,
        language: "en",
        found: true,
        phonetic: entry.phonetic,
        definitionEn: entry.definitionEn,
        definitionZh: entry.definitionZh,
        rootsAffixes: entry.rootsAffixes,
        synonyms: entry.synonyms,
        antonyms: entry.antonyms,
        vocabTier: entry.vocabTier,
      });
    } catch (err) {
      console.error("[dictionary API]", err);
      return NextResponse.json({ error: "Internal server error" }, { status: 500 });
    }
  }

  if (!CHINESE_CHAR_PATTERN.test(word)) {
    return NextResponse.json(
      { error: "Invalid word format: must contain only Chinese characters" },
      { status: 400 }
    );
  }

  try {
    const entry = await lookupChineseWord(word);

    if (!entry) {
      return NextResponse.json({ word, pinyin: null, definition: null });
    }

    return NextResponse.json({
      word,
      pinyin: entry.pinyin,
      definition: entry.definition,
      ...(entry.traditional ? { traditional: entry.traditional } : {}),
    });
  } catch (err) {
    console.error("[dictionary API]", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
