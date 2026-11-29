import { Redis } from '@upstash/redis';
import { NextRequest, NextResponse } from 'next/server';
import { EnsembleType, Song, SongMap } from '@/types/song';

const redis = Redis.fromEnv();
const TODO_KEY = 'todolist';

async function getTodoMap(): Promise<SongMap> {
  return (await redis.get<SongMap>(TODO_KEY)) ?? {};
}

async function setTodoMap(todoMap: SongMap): Promise<void> {
  await redis.set(TODO_KEY, todoMap);
}

function normalizeEnsembleType(value: unknown): EnsembleType {
  return value === 'duet' || value === 'chorus' ? value : 'none';
}

// 获取单首待办歌曲
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const todoMap = await getTodoMap();
    const song = todoMap[id];

    if (!song) {
      return NextResponse.json({
        success: false,
        error: '歌曲不存在'
      }, { status: 404 });
    }

    return NextResponse.json({
      success: true,
      data: song
    });
  } catch (error) {
    return NextResponse.json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    }, { status: 500 });
  }
}

// 更新待办歌曲
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const body = await request.json();
    const { name, singers, tags, key, notes } = body;

    const todoMap = await getTodoMap();
    const existingSong = todoMap[id];

    if (!existingSong) {
      return NextResponse.json({
        success: false,
        error: '歌曲不存在'
      }, { status: 404 });
    }

    if (!name || !name.trim()) {
      return NextResponse.json({
        success: false,
        error: '歌曲名称是必填项'
      }, { status: 400 });
    }

    if (!singers || !Array.isArray(singers) || singers.length === 0) {
      return NextResponse.json({
        success: false,
        error: '至少需要一个参考歌手'
      }, { status: 400 });
    }

    const updatedSong: Song = {
      id,
      name: name.trim(),
      singers: singers.filter((s: string) => s.trim()).map((s: string) => s.trim()),
      tags: tags ? tags.filter((t: string) => t.trim()).map((t: string) => t.trim()) : [],
      key: key === null ? null : (typeof key === 'number' ? key : 0),
      notes: notes?.trim() || undefined,
      lyrics: existingSong.lyrics,
      featured: body.featured === true,
      pinned: typeof body.pinned === 'boolean' ? body.pinned : existingSong.pinned === true,
      ensembleType: normalizeEnsembleType(body.ensembleType),
      createdAt: existingSong.createdAt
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

// 删除待办歌曲
export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const todoMap = await getTodoMap();

    if (!todoMap[id]) {
      return NextResponse.json({
        success: false,
        error: '歌曲不存在'
      }, { status: 404 });
    }

    delete todoMap[id];
    await setTodoMap(todoMap);

    return NextResponse.json({
      success: true,
      message: '歌曲删除成功'
    });
  } catch (error) {
    return NextResponse.json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    }, { status: 500 });
  }
}
