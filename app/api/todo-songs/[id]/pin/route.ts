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

// 切换待办歌曲的 pin 状态
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const body = await request.json();

    if (typeof body.pinned !== 'boolean') {
      return NextResponse.json({
        success: false,
        error: 'pinned 参数必须为布尔值'
      }, { status: 400 });
    }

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
      pinned: body.pinned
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
