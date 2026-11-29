import { Redis } from '@upstash/redis';
import { NextRequest, NextResponse } from 'next/server';
import { v4 as uuidv4 } from 'uuid';
import { EnsembleType, Song, SongMap } from '@/types/song';

const redis = Redis.fromEnv();
const TODO_KEY = 'todolist';
const SONGLIST_KEY = 'songlist';

function normalizeEnsembleType(value: Song['ensembleType']): EnsembleType {
  return value === 'duet' || value === 'chorus' ? value : 'none';
}

// 把待办歌曲移动到公开歌单
export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const [todoMap, songMap] = await Promise.all([
      redis.get<SongMap>(TODO_KEY),
      redis.get<SongMap>(SONGLIST_KEY)
    ]);
    const todoSongs = todoMap ?? {};
    const songs = songMap ?? {};
    const todoSong = todoSongs[id];

    if (!todoSong) {
      return NextResponse.json({
        success: false,
        error: '歌曲不存在'
      }, { status: 404 });
    }

    const newId = uuidv4();
    const promotedSong: Song = {
      id: newId,
      name: todoSong.name,
      singers: todoSong.singers,
      tags: todoSong.tags,
      key: todoSong.key,
      notes: todoSong.notes,
      lyrics: todoSong.lyrics,
      featured: todoSong.featured === true,
      pinned: todoSong.pinned === true,
      ensembleType: normalizeEnsembleType(todoSong.ensembleType),
      createdAt: new Date().toISOString()
    };

    delete todoSongs[id];
    songs[newId] = promotedSong;

    await Promise.all([
      redis.set(TODO_KEY, todoSongs),
      redis.set(SONGLIST_KEY, songs)
    ]);

    return NextResponse.json({
      success: true,
      data: promotedSong
    });
  } catch (error) {
    return NextResponse.json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    }, { status: 500 });
  }
}
