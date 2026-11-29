import { Redis } from '@upstash/redis';
import { NextRequest, NextResponse } from 'next/server';
import { SongMap } from '@/types/song';

const redis = Redis.fromEnv();
const TODO_KEY = 'todolist';

async function getTodoMap(): Promise<SongMap> {
  return (await redis.get<SongMap>(TODO_KEY)) ?? {};
}

async function setTodoMap(todoMap: SongMap): Promise<void> {
  await redis.set(TODO_KEY, todoMap);
}

// 保存待办歌曲的歌词
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const body = await request.json();
    const lyrics = typeof body.lyrics === 'string' ? body.lyrics.trim() : '';

    const todoMap = await getTodoMap();
    const existingSong = todoMap[id];

    if (!existingSong) {
      return NextResponse.json({
        success: false,
        error: '歌曲不存在'
      }, { status: 404 });
    }

    const updatedSong = {
      ...existingSong,
      lyrics: lyrics || undefined
    };

    todoMap[id] = updatedSong;
    await setTodoMap(todoMap);

    return NextResponse.json({
      success: true,
      data: updatedSong
    });
  } catch (error) {
    return NextResponse.json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    }, { status: 500 });
  }
}
