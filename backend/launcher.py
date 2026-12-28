from backend.app.main import app
import os
import uvicorn

if __name__ == '__main__':
    uvicorn.run(app, host=os.getenv('HOST', '127.0.0.1'), port=int(os.getenv('PORT', '8787')), reload=False)
